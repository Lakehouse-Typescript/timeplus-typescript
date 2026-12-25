import type { Socket } from "node:net";
import { toDbError } from "../../common/errors.ts";
import type { ServerCore } from "../core.ts";
import { ByteInput } from "../wire/byte-input.ts";
import { ByteOutput } from "../wire/byte-output.ts";
import type { HttpRoute } from "./exchange.ts";
import { BadRequest, type HttpRequest, type RequestLimits, readRequest } from "./request.ts";
import { HttpResponse } from "./response.ts";
import type { NamedSessions } from "./sessions.ts";

const MAX_KEEP_ALIVE_REQUESTS = 100;

/** Answers the requests of one connection, one after the other. */
export async function serveHttp(core: ServerCore, socket: Socket, routes: readonly HttpRoute[], sessions: NamedSessions): Promise<void> {
	socket.setNoDelay(true);
	socket.on("timeout", () => {
		// If the thread was busy, the next request may have come in time and is only not read yet.
		const { bytesRead } = socket;
		setImmediate(() => {
			if (socket.bytesRead === bytesRead) socket.destroy();
		});
	});
	const input = new ByteInput(socket);
	const output = new ByteOutput(socket);
	const { remoteAddress: address = "", remotePort: port = 0 } = socket;
	const { settings } = core.engine;
	input.patience = { milliseconds: settings.number("http_receive_timeout") * 1000, address: `${address}:${port}` };
	output.timeout = settings.number("http_send_timeout") * 1000;
	const secureAge = "encrypted" in socket ? settings.number("hsts_max_age") : 0;
	const limits: RequestLimits = {
		uriSize: settings.number("http_max_uri_size"),
		fields: settings.number("http_max_fields"),
		fieldNameSize: settings.number("http_max_field_name_size"),
		fieldValueSize: settings.number("http_max_field_value_size"),
	};
	const keepAliveTimeout = Number(core.option("keep_alive_timeout") ?? 10);
	const log = (error: unknown): void => core.engine.log("error", "HTTPServerConnection", toDbError(error).display());
	try {
		for (let left = MAX_KEEP_ALIVE_REQUESTS - 1; !core.isStopping && (await serveNext(left)); left--);
	} catch (error) {
		log(error);
	} finally {
		output.end();
	}

	/** Waits for a request and answers it. Returns whether another one can follow. While it waits, nothing holds the last query and its memory. */
	async function serveNext(left: number): Promise<boolean> {
		socket.setTimeout(keepAliveTimeout * 1000);
		let request: HttpRequest | undefined;
		try {
			request = await readRequest(input, limits, { address, port });
		} catch (error) {
			if (!(error instanceof BadRequest)) throw error;
			log(error);
			output.send(Buffer.from("HTTP/1.1 400 Bad Request\r\nConnection: Close\r\n\r\n"));
			return false;
		}
		socket.setTimeout(0);
		if (!request) return false;
		const response = new HttpResponse(output, {
			version: request.version,
			isHead: request.method === "HEAD",
			keepAlive: request.wantsKeepAlive && left > 0,
			keepAliveTimeout,
			requestsLeft: left,
		});
		if (secureAge > 0) response.set("Strict-Transport-Security", `max-age=${secureAge}`);
		await core.answering(answer(request, response));
		if (!response.hasEnded || !response.keepAlive || !output.isOpen) return false;
		// What was not read of the body would be taken for the next request.
		await request.body.drain();
		return true;
	}

	async function answer(request: HttpRequest, response: HttpResponse): Promise<void> {
		const route = routes.find((one) => one.matches(request));
		if (!route) {
			if (!/^(GET|HEAD|POST)$/.test(request.method)) return response.refuse(501);
			response.keepAlive = false;
			response.status = 404;
			response.end(Buffer.from(`There is no HTTP handle for path ${request.uri}\n\n`, "latin1"));
			return;
		}
		if (request.wantsContinue) output.send(Buffer.from(`${request.version} 100 Continue\r\n\r\n`));
		const onGone = (callback: (isClosed: boolean) => void): (() => void) => {
			const closed = (): void => callback(true);
			const ended = (): void => callback(false);
			socket.on("close", closed);
			socket.on("end", ended);
			if (socket.destroyed) closed();
			else if (input.isAtEnd) ended();
			return () => {
				socket.off("close", closed);
				socket.off("end", ended);
			};
		};
		try {
			await route.handle({ core, sessions, request, response, onGone });
		} catch (error) {
			log(error);
			response.refuse(500);
		}
	}
}
