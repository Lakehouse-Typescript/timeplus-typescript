/** Connections to other servers that are used again, and servers that take the place of each other. */

export interface Poolable {
	/** Nothing is underway, so that somebody else can use it. */
	readonly isFree: boolean;
	/** Whether the other side still answers. */
	ping(): Promise<boolean>;
	close(): void;
}

/** A connection that has to be given back, by {@link release} or {@link drop}. */
export interface Lease<Connection> {
	readonly connection: Connection;
	/** Keeps it for others, unless something is underway. */
	release(): void;
	/** Closes it. */
	drop(): void;
}

/** Connections to one server, up to a number of them. */
export class Pool<Connection extends Poolable> {
	readonly #open: () => Promise<Connection>;
	readonly #size: number;
	readonly #idle: Connection[] = [];
	#used = 0;
	readonly #waiting: (() => void)[] = [];
	#isClosed = false;

	constructor(size: number, open: () => Promise<Connection>) {
		this.#size = size;
		this.#open = open;
	}

	/** An idle connection or a new one, or nothing if all are in use for so many milliseconds. */
	async take(patience: number): Promise<Lease<Connection> | undefined> {
		if (this.#used >= this.#size && !(await this.#wait(patience))) return undefined;
		this.#used++;
		try {
			for (let idle = this.#idle.pop(); idle; idle = this.#idle.pop()) {
				if (await idle.ping()) return this.#lease(idle);
				idle.close();
			}
			return this.#lease(await this.#open());
		} catch (error) {
			this.#leave();
			throw error;
		}
	}

	#lease(connection: Connection): Lease<Connection> {
		let isOver = false;
		const end = (keep: boolean): void => {
			if (isOver) return;
			isOver = true;
			if (keep && connection.isFree && !this.#isClosed) this.#idle.push(connection);
			else connection.close();
			this.#leave();
		};
		return { connection, release: () => end(true), drop: () => end(false) };
	}

	#leave(): void {
		this.#used--;
		this.#waiting.shift()?.();
	}

	/** True when there is a place. */
	async #wait(patience: number): Promise<boolean> {
		const deadline = performance.now() + patience;
		while (this.#used >= this.#size) {
			const left = deadline - performance.now();
			if (left <= 0) return false;
			await new Promise<void>((done) => {
				const wake = (): void => {
					clearTimeout(timer);
					done();
				};
				const timer = setTimeout(
					() => {
						this.#waiting.splice(this.#waiting.indexOf(wake), 1);
						done();
					},
					Math.min(left, 0x7fffffff),
				);
				this.#waiting.push(wake);
			});
		}
		return true;
	}

	/** Closes the idle connections, and the others when they come back. */
	close(): void {
		this.#isClosed = true;
		for (const connection of this.#idle.splice(0)) connection.close();
	}
}

/** One of several servers with the same data. */
export interface Replica<Connection extends Poolable> {
	readonly pool: Pool<Connection>;
	/** Those with the least number are tried first. */
	readonly priority: number;
}

export interface FailoverOptions<Server> {
	/** How many times all servers are tried. */
	readonly tries: number;
	/** Milliseconds to wait for a server whose connections are all in use. */
	readonly patience: number;
	/** Hears that a server could not be reached, or that all of its connections are in use. What it throws ends the search. */
	failed(server: Server, attempt: number, error?: unknown): void;
}

/** The first server that answers gets the connection. It is the last one to be asked for the next. */
export async function takeFrom<Connection extends Poolable, Server extends Replica<Connection>>(
	servers: Server[],
	{ tries, patience, failed }: FailoverOptions<Server>,
): Promise<Lease<Connection> | undefined> {
	for (let attempt = 1; attempt <= tries; attempt++) {
		for (const server of [...servers].sort((a, b) => a.priority - b.priority)) {
			try {
				const lease = await server.pool.take(patience);
				if (lease) {
					servers.splice(servers.indexOf(server), 1);
					servers.push(server);
					return lease;
				}
				failed(server, attempt);
			} catch (error) {
				failed(server, attempt, error);
			}
		}
	}
	return undefined;
}
