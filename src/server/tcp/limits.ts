import type { Settings } from "../../common/settings.ts";

/** What settings say about a connection itself. Times are in milliseconds. */
export interface ConnectionLimits {
	/** How long a client may do nothing between queries. */
	readonly idleTime: number;
	/** How long the server waits for blocks, looking from time to time. */
	readonly receiving: { readonly timeout: number; readonly pause: number };
	readonly sendTimeout: number;
	/** Pauses with which clients test what they do when a server is slow. */
	readonly pauses: { readonly query: number; readonly tablesStatus: number };
	/** Which of the next blocks something follows that no client knows; 0 is none. */
	readonly blockOfUnknownPacket: number;
}

export function connectionLimits(settings: Settings): ConnectionLimits {
	const seconds = (name: string): number => settings.number(name) * 1000;
	const poll = seconds("poll_interval");
	const idle = seconds("idle_connection_timeout");
	const pause = Math.min(poll, idle);
	const timeout = seconds("receive_timeout");
	return {
		// The connection is only looked at after each pause.
		idleTime: pause > 0 ? Math.ceil(idle / pause) * pause : 1,
		receiving: { timeout, pause: Math.max(5, Math.min(poll, timeout)) },
		sendTimeout: seconds("send_timeout"),
		pauses: { query: settings.number("sleep_after_receiving_query_ms"), tablesStatus: settings.number("sleep_in_send_tables_status_ms") },
		blockOfUnknownPacket: settings.number("unknown_packet_in_send_data"),
	};
}

/** Whole seconds that a client was waited for when it is found to be too late. */
export function secondsUntilLate({ timeout, pause }: ConnectionLimits["receiving"]): number {
	const most = Math.floor(timeout / 1000);
	let waited = pause;
	while (Math.floor(waited / 1000) <= most) waited += pause;
	return Math.floor(waited / 1000);
}
