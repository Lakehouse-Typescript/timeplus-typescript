import type { Value } from "../../columns/index.ts";
import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { type ErrorCodeName, ErrorCodes } from "../../common/error-codes.ts";
import { SystemError } from "../../common/errors.ts";
import { QueryContext, type Session } from "../../interpreter/context.ts";
import { executeQuery } from "../../interpreter/execute.ts";
import type { HttpExchange } from "../http/exchange.ts";
import type { Form } from "../http/form.ts";
import { type Json, type JsonObject, writeJson } from "./json.ts";

/** What a request to the REST interface is answered with. */
export interface Answer {
	readonly status: number;
	/** JSON, or a text that is sent as it is. */
	readonly body: Json;
}

/** Answers one kind of requests. Gives nothing if it has sent the answer itself. */
export type RestHandler = (request: RestRequest) => Promise<Answer | undefined> | Answer | undefined;

interface RestRequestOptions {
	readonly exchange: HttpExchange;
	readonly session: Session;
	readonly context: QueryContext;
	readonly form: Form;
	/** The parts of the path that a route has names for, as ordinary strings. */
	readonly path: ReadonlyMap<string, string>;
}

/** One request to the REST interface, with what handlers need to answer it. */
export class RestRequest {
	readonly exchange: HttpExchange;
	readonly session: Session;
	/** Settings and the id for all queries of the request. */
	readonly context: QueryContext;
	readonly form: Form;
	readonly path: ReadonlyMap<string, string>;
	/** The database that the request is about, an ordinary string. */
	readonly database: string;

	constructor({ exchange, session, context, form, path }: RestRequestOptions) {
		this.exchange = exchange;
		this.session = session;
		this.context = context;
		this.form = form;
		this.path = path;
		const header = exchange.request.headers.first("x-timeplus-database", "x-proton-database");
		this.database = path.get("database") || decodeUtf8(header || session.currentDatabase);
	}

	get id(): string {
		return this.context.queryId;
	}

	/** An object of the request itself or, if it has no size, an empty one. */
	async payload(): Promise<JsonObject> {
		const { headers, body } = this.exchange.request;
		const size = Number(headers.get("content-length") ?? 0);
		if (!(size > 0)) return {};
		const pieces: Uint8Array[] = [];
		for await (const piece of body) pieces.push(piece);
		let value: unknown;
		try {
			value = JSON.parse(Buffer.concat(pieces).toString("utf8"));
		} catch {
			throw new SystemError(0, "JSON Exception: JSON parser error.");
		}
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new SystemError(0, "Bad cast exception: Can not convert to Poco::JSON::Object::Ptr");
		}
		return value as JsonObject;
	}

	/** A parameter that is on unless it says otherwise. */
	flag(name: string, otherwise: boolean): boolean {
		const value = this.form.get(name) ?? "";
		return value === "" ? otherwise : value !== "false" && value !== "0";
	}

	#newContext(): QueryContext {
		const { session, context } = this;
		return new QueryContext(session, { queryId: context.queryId, settings: context.settings.clone() });
	}

	/** Runs a query, which is an ordinary string, and gives its rows. */
	async run(sql: string): Promise<Value[][]> {
		const { rows } = await executeQuery(encodeUtf8(sql), this.#newContext());
		const found: Value[][] = [];
		if (!rows) return found;
		for await (const chunk of rows) {
			for (let row = 0; row < chunk.rows; row++) found.push(chunk.columns.map((column) => column.get(row)));
		}
		return found;
	}

	/** Rows of a table of the server, as objects with the texts of the columns. Everybody may see what the server says about itself. */
	async read<Name extends string>(columns: readonly Name[], from: string): Promise<Record<Name, string>[]> {
		const rows = await this.run(`SELECT ${columns.join(", ")} FROM ${from} SETTINGS show_uuid = 1, _tp_internal_system_open_sesame = 1`);
		return rows.map((row) => {
			return Object.fromEntries(columns.map((name, i) => [name, decodeUtf8(String(row[i]))])) as Record<Name, string>;
		});
	}

	done(body: JsonObject = {}): Answer {
		return { status: 200, body: { request_id: this.id, ...body } };
	}

	refuse(code: ErrorCodeName | number, message: string, status = 400, id = this.id): Answer {
		return { status, body: errorBody(typeof code === "number" ? code : ErrorCodes[code], message, id) };
	}

	/** Refuses if a check has found something. */
	refuseIf(message: string | undefined): Answer | undefined {
		return message === undefined ? undefined : this.refuse("BAD_REQUEST_PARAMETER", message);
	}
}

export const errorBody = (code: number, message: string, id: string): JsonObject => ({ code, error_msg: message, request_id: id });

export const bytesOf = (body: Json): Uint8Array => Buffer.from(typeof body === "string" ? body : writeJson(body), "utf8");
