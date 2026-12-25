import type { Credentials } from "../../access/passwords.ts";
import { decodeUtf8 } from "../../common/bstr.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { randomUuid } from "../../common/uuid.ts";
import { QueryContext, Session } from "../../interpreter/context.ts";
import type { PortMode } from "../core.ts";
import { errorText } from "../error-text.ts";
import type { HttpExchange, HttpHandler } from "../http/exchange.ts";
import type { Form } from "../http/form.ts";
import { authorizationOf, logInWith } from "../http/log-in.ts";
import { formOf } from "../http/query-handler.ts";
import { decodeUri, type HttpRequest } from "../http/request.ts";
import { sessionOf } from "../http/sessions.ts";
import { statusOfError } from "../http/status.ts";
import { type Answer, bytesOf, errorBody, RestRequest } from "./request.ts";
import { findRoute } from "./routes.ts";

/** The REST interface below `/proton` and `/timeplusd`. */

/** Everybody may ask for these. */
const isOpen = ({ method, uri }: HttpRequest): boolean => method === "GET" && /^\/(proton|timeplusd)\/(ping|info)$/.test(uri);

const askForPassword: ReadonlySet<string> = new Set(["UNKNOWN_USER", "WRONG_PASSWORD", "REQUIRED_PASSWORD"]);

/** The name and the password, and the key for quotas: from header fields of our own, from `Authorization`, or from the parameters. */
function credentialsOf(request: HttpRequest, form: Form): { user: string; credentials: Credentials; quotaKey: string } {
	const { headers } = request;
	const [user, password, quotaKey] = ["user", "key", "quota"].map((name) => headers.first(`x-timeplus-${name}`, `x-proton-${name}`));
	if (!user && !password && !quotaKey) return { ...authorizationOf(request, form), quotaKey: form.get("quota_key") ?? "" };
	if (headers.get("authorization") !== undefined || ["user", "password", "quota_key"].some((name) => form.has(name))) {
		throw new DbError(
			"AUTHENTICATION_FAILED",
			"Invalid authentication: it is not allowed to use HTTP headers and other authentication methods simultaneously",
		);
	}
	return { user: user!, credentials: { kind: "password", password: password! }, quotaKey: quotaKey! };
}

async function answer(exchange: HttpExchange, mode: PortMode, releases: (() => void)[]): Promise<Answer | undefined> {
	const { core, request, response } = exchange;
	const { headers, method, uri } = request;
	const form = formOf(request, core.engine.settings);
	let session: Session;
	if (isOpen(request)) session = new Session(core.engine, "", { interface: "http" });
	else {
		const { user, credentials, quotaKey } = credentialsOf(request, form);
		const found = sessionOf(exchange, form, await logInWith(core, request, user, credentials, quotaKey));
		releases.push(found.release);
		session = found.session;
	}
	const idHeaders = ["x-timeplus-request-id", "x-timeplus-query-id", "x-proton-request-id", "x-proton-query-id"];
	const queryId = headers.first(...idHeaders) || randomUuid();
	const settings = session.settings.clone();
	if (mode.isSnapshot) settings.set("query_mode", "table");
	if (mode.isClickhouseCompatible) settings.set("is_clickhouse_compatible", "1");
	const key = headers.first("x-timeplus-idempotent-id", "x-proton-idempotent-id");
	if (key !== "") settings.set("idempotent_id", key);
	response.set("x-timeplus-query-id", queryId).announceKeepAlive();
	const route = findRoute(method, uri);
	if (!route) return { status: 404, body: `${Buffer.from(bytesOf(errorBody(78, "Unknown URI", queryId))).toString("utf8")}\n` };
	const path = new Map<string, string>();
	for (const [name, value] of Object.entries(route.path)) if (value !== undefined) path.set(name, decodeUtf8(decodeUri(value)));
	const context = new QueryContext(session, { queryId, settings });
	return route.handle(new RestRequest({ exchange, session, context, form, path }));
}

/** Answers all requests to the REST interface. */
export const restHandler =
	(mode: PortMode): HttpHandler =>
	async (exchange) => {
		const { core, request, response } = exchange;
		response.set("Content-Type", "application/json; charset=UTF-8").useChunks();
		const releases: (() => void)[] = [];
		try {
			const found = await answer(exchange, mode, releases);
			if (!found) return;
			response.status = found.status;
			response.end(bytesOf(found.body));
		} catch (thrown) {
			const error = toDbError(thrown);
			const text = errorText(error);
			core.engine.log("error", "RestHTTPRequestHandler", text);
			if (response.hasStarted) return response.end();
			response.set("x-timeplus-exception-code", String(error.code));
			if (askForPassword.has(error.codeName)) {
				response.status = 401;
				response.set("WWW-Authenticate", 'Basic realm="proton server HTTP API"');
			} else response.status = statusOfError(error);
			if (request.wantsContinue && !request.body.isDone) response.keepAlive = false;
			response.end(bytesOf(`${Buffer.from(bytesOf(errorBody(error.code, decodeUtf8(text), ""))).toString("utf8")}\n`));
		} finally {
			for (const release of releases.reverse()) release();
		}
	};
