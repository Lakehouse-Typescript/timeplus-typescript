import type { ServerCore } from "../core.ts";
import type { HttpRequest } from "./request.ts";
import type { HttpResponse } from "./response.ts";
import type { NamedSessions } from "./sessions.ts";

/** A request, its answer, and what the server around them has. */
export interface HttpExchange {
	readonly core: ServerCore;
	readonly sessions: NamedSessions;
	readonly request: HttpRequest;
	readonly response: HttpResponse;
	/** Calls back when the client goes away. `isClosed` is false if it has only said that it will send nothing more. Returns how to stop that. */
	onGone(callback: (isClosed: boolean) => void): () => void;
}

/** Answers a kind of requests. */
export type HttpHandler = (exchange: HttpExchange) => Promise<void> | void;

/** Says which requests a handler is for. */
export interface HttpRoute {
	matches(request: HttpRequest): boolean;
	readonly handle: HttpHandler;
}
