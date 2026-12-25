/** `fetch` that can be told how long a connection may take to come about. */

/** What a request may be given in addition. Where nothing is known of connections, as in browsers, it means nothing. */
export interface PatientInit extends RequestInit {
	/** Milliseconds. */
	readonly connectTimeout?: number;
}

export type PatientFetch = (input: string | URL | Request, init?: PatientInit) => Promise<Response>;

/** What `fetch` of Node.js sends its requests with. */
type Dispatcher = object;

const dispatchers = new Map<number, Dispatcher | undefined>();

/** Node.js has its client under this name for all copies of the same library, once `fetch` was used. */
async function dispatcherFor(connectTimeout: number): Promise<Dispatcher | undefined> {
	if (dispatchers.has(connectTimeout)) return dispatchers.get(connectTimeout);
	await fetch("data:,");
	const usual = (globalThis as Record<symbol, unknown>)[Symbol.for("undici.globalDispatcher.1")] as Dispatcher | undefined;
	const Client = usual?.constructor as (new (options: object) => Dispatcher) | undefined;
	const own = Client && new Client({ connect: { timeout: connectTimeout } });
	dispatchers.set(connectTimeout, own);
	return own;
}

export const patientFetch: PatientFetch = async (input, init = {}) => {
	const { connectTimeout, ...rest } = init;
	if (!connectTimeout) return fetch(input, rest);
	return fetch(input, { ...rest, dispatcher: await dispatcherFor(connectTimeout) } as RequestInit);
};
