import type { Credentials } from "../access/passwords.ts";
import type { ClientInfo, Engine, Session } from "../interpreter/context.ts";

/** What the handlers of the protocols share: the engine, and what the server knows about users and about itself. */
export interface ServerCore {
	readonly engine: Engine;
	readonly displayName: string;
	readonly isStopping: boolean;
	/** The ports that are open. */
	readonly ports: { readonly http?: number; readonly table_http?: number };
	/** Gives an answer to a client. A server that is to stop waits for it. */
	answering<T>(answer: Promise<T>): Promise<T>;
	/** The value of a key of the configuration, or `undefined`. */
	option(key: string): string | undefined;
	/** Sets the header fields that the configuration has for pages from elsewhere; false if it has none. */
	addOriginHeaders(set: (name: string, value: string) => void): boolean;
	/** Checks who a client is, and gives a session with the settings of the user. Throws `AUTHENTICATION_FAILED`. */
	logIn(user: string, credentials: Credentials, client: ClientInfo): Promise<Session>;
}

/** Which kind of port a client came to. */
export interface PortMode {
	/** Streams are read as tables. */
	readonly isSnapshot: boolean;
	/** Types and functions have the names of ClickHouse too. */
	readonly isClickhouseCompatible: boolean;
}
