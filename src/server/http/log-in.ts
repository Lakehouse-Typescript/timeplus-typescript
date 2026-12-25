import type { Credentials } from "../../access/passwords.ts";
import { bytesToString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import type { ClientInfo, Session } from "../../interpreter/context.ts";
import type { ServerCore } from "../core.ts";
import type { Form } from "./form.ts";
import type { HttpRequest } from "./request.ts";

const refuse = (reason: string): never => {
	throw new DbError("AUTHENTICATION_FAILED", reason);
};

/**
 * The name and the password of a request: from the header `Authorization`, from the parameters, or else those of `default`. Proton does not
 * look at the headers `X-Timeplus-User` and `X-Timeplus-Key`, so neither do we.
 */
export function authorizationOf({ headers }: HttpRequest, form: Form): { user: string; credentials: Credentials } {
	const authorization = headers.get("authorization");
	if (authorization === undefined) {
		const user = form.get("user") ?? "default";
		if (user === "") refuse("Got an empty user name from authentication via parameters");
		return { user, credentials: { kind: "password", password: form.get("password") ?? "" } };
	}
	if (form.has("user") || form.has("password")) {
		refuse("Invalid authentication: it is not allowed to use Authorization HTTP header and authentication via parameters simultaneously");
	}
	const [, scheme = "", value = ""] = /^\s*(\S+)\s*(.*?)\s*$/s.exec(authorization) ?? [];
	switch (scheme.toLowerCase()) {
		case "basic": {
			const text = bytesToString(new Uint8Array(Buffer.from(value, "base64")));
			const colon = text.indexOf(":");
			const user = colon < 0 ? text : text.slice(0, colon);
			if (user === "") refuse("Got an empty user name from Authorization HTTP header");
			return { user, credentials: { kind: "password", password: colon < 0 ? "" : text.slice(colon + 1) } };
		}
		case "negotiate":
			return value === ""
				? refuse("Invalid authentication: SPNEGO challenge is empty")
				: refuse("Invalid authentication: 'Negotiate' HTTP Authorization failure");
		default:
			return refuse(`Invalid authentication: '${scheme}' HTTP Authorization scheme is not supported`);
	}
}

/** Checks who sent a request and gives a new session for it. */
export function logInOverHttp(core: ServerCore, request: HttpRequest, form: Form): Promise<Session> {
	const { user, credentials } = authorizationOf(request, form);
	let quotaKey = request.headers.first("x-timeplus-quota", "x-proton-quota");
	if (form.has("quota_key")) {
		if (quotaKey !== "") {
			throw new DbError(
				"BAD_ARGUMENTS",
				"Invalid authentication: it is not allowed to use quota key as HTTP header and as parameter simultaneously",
			);
		}
		quotaKey = form.get("quota_key")!;
	}
	return logInWith(core, request, user, credentials, quotaKey);
}

/** Checks a user, and gives a new session that knows who the client is. */
export function logInWith(
	core: ServerCore,
	request: HttpRequest,
	user: string,
	credentials: Credentials,
	quotaKey: string,
): Promise<Session> {
	const { headers, method, address, port } = request;
	const client: ClientInfo = {
		interface: "http",
		address,
		port,
		...(method === "GET" && { httpMethod: "get" }),
		...(method === "POST" && { httpMethod: "post" }),
		httpUserAgent: headers.first("user-agent"),
		httpReferer: headers.first("referer"),
		forwardedFor: headers.first("x-forwarded-for"),
		quotaKey,
	};
	return core.logIn(user, credentials, client);
}
