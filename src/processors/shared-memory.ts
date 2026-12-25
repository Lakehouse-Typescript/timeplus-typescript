import type { DbError } from "../common/errors.ts";
import { isTooMuch, memoryError, picksQueries } from "../common/memory-limit.ts";
import { formatReadableSize } from "../common/readable.ts";
import type { Engine, QueryContext } from "../interpreter/context.ts";

/** Milliseconds in which a query that has to end gives its memory back. After that another one may have to end too. */
const TIME_TO_END = 2000;

/** What one query takes. */
interface Share {
	used: number;
	/** The query that is over this the most has to stop. */
	readonly fair: number;
	/** Whether another query can be stopped to make room for this one. */
	readonly picks: boolean;
	isPicked: boolean;
	/** Until then the query may take its time to end, if it has to. */
	endsUntil: number;
}

/** Memory that queries which run at the same time have together: those of a user, or all of the server. */
export class SharedMemory {
	readonly #owner: "User" | "(total)";
	readonly #limit: () => number;
	readonly #shares = new Map<QueryContext, Share>();
	#used = 0;

	constructor(owner: "User" | "(total)", limit: () => number) {
		this.#owner = owner;
		this.#limit = limit;
	}

	get isEmpty(): boolean {
		return this.#shares.size === 0;
	}

	/** Takes in a query until it ends. */
	enter(root: QueryContext, fairSetting: string, onLeave: () => void): void {
		if (this.#shares.has(root)) return;
		const fair = root.settings.number(fairSetting);
		const share = { used: 0, fair, picks: picksQueries(root.settings, fair), isPicked: false, endsUntil: 0 };
		this.#shares.set(root, share);
		root.onEnd(() => {
			this.#shares.delete(root);
			this.#used -= share.used;
			onLeave();
		});
	}

	/** Must be told whenever a query takes or gives back memory. `piece` is what it has taken just now. */
	add({ root }: QueryContext, bytes: number, piece: number): DbError | undefined {
		const share = this.#shares.get(root);
		if (!share) return undefined;
		share.used += bytes;
		this.#used += bytes;
		const limit = this.#limit();
		if (limit === 0 || !isTooMuch(this.#used, limit)) return undefined;
		const picked = share.isPicked ? share : share.picks ? this.#pick() : undefined;
		if (picked && picked !== share) {
			picked.isPicked = true;
			return undefined;
		}
		return memoryError(this.#used, piece, limit, this.#owner, picked !== undefined);
	}

	/** Ends the query that takes the most memory, if none is about to end already. Returns false if there is nothing to end. */
	stopLargest(error: DbError): boolean {
		const time = performance.now();
		let largest: QueryContext | undefined;
		let most: Share | undefined;
		for (const [query, share] of this.#shares) {
			if (share.used > 0 && time < share.endsUntil) return true;
			if (share.used > (most?.used ?? 0) && !query.abort.signal.aborted) [largest, most] = [query, share];
		}
		if (!most) return false;
		most.endsUntil = time + TIME_TO_END;
		largest!.abort.abort(error);
		return true;
	}

	/** The query that takes most of what it should. */
	#pick(): Share | undefined {
		const ratio = ({ used, fair }: Share): number => (fair > 0 ? used / fair : 0);
		let picked: Share | undefined;
		for (const share of this.#shares.values()) if (ratio(share) > (picked ? ratio(picked) : 0)) picked = share;
		return picked;
	}
}

/** The largest `max_memory_usage_for_user` of the queries of a user that run now, and their memory. */
interface User {
	limit: number;
	readonly memory: SharedMemory;
}

const users = new WeakMap<Engine, Map<string, User>>();
const servers = new WeakMap<Engine, SharedMemory>();

/** The memory of the user of a query, or undefined if there is no limit. */
function memoryOfUser({ engine, settings, currentUser }: QueryContext): { memory: SharedMemory; onLeave: () => void } | undefined {
	const limit = settings.number("max_memory_usage_for_user");
	let known = users.get(engine);
	let user = known?.get(currentUser);
	if (!user) {
		if (limit === 0) return undefined;
		const created: User = { limit, memory: new SharedMemory("User", () => created.limit) };
		if (!known) users.set(engine, (known = new Map()));
		known.set(currentUser, (user = created));
	}
	user.limit = Math.max(user.limit, limit);
	const { memory } = user;
	return { memory, onLeave: () => memory.isEmpty && known?.delete(currentUser) };
}

/** The memory of all queries, or undefined if there is no limit. */
function memoryOfServer({ engine }: QueryContext): SharedMemory | undefined {
	const { memoryLimits } = engine;
	if (!memoryLimits) return undefined;
	let memory = servers.get(engine);
	if (!memory) servers.set(engine, (memory = new SharedMemory("(total)", () => memoryLimits.total)));
	return memory;
}

/** Ends the query of a server that takes the most, if there is no room for objects any more. */
export function makeRoom(engine: Engine, used: number, limit: number): void {
	const error = memoryError(used, 0, limit, "(total)", true);
	if (error && servers.get(engine)?.stopLargest(error)) return;
	engine.log("warning", "MemoryTracker", `Objects take ${formatReadableSize(used)} of memory, and no query can be ended for that`);
}

/** All memory with a limit that a query has a share of. */
export function sharedMemories({ root }: QueryContext): readonly SharedMemory[] {
	const found: SharedMemory[] = [];
	const user = memoryOfUser(root);
	if (user) {
		user.memory.enter(root, "memory_overcommit_ratio_denominator", user.onLeave);
		found.push(user.memory);
	}
	const server = memoryOfServer(root);
	if (server) {
		server.enter(root, "memory_overcommit_ratio_denominator_for_user", () => {});
		found.push(server);
	}
	return found;
}
