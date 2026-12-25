import { randomUuid } from "../../common/uuid.ts";
import type { HttpExchange } from "./exchange.ts";

/** Says that the server is there. */
export function answerPing({ request, response }: HttpExchange): void {
	response.set("Content-Type", "application/json; charset=UTF-8").useChunks();
	response.set("x-timeplus-query-id", request.headers.first("x-timeplus-query-id", "x-proton-query-id") || randomUuid());
	response.announceKeepAlive();
	response.end(Buffer.from('{"status":"UP"}'));
}
