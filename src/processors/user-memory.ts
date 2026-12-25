import type { DbError } from "../common/errors.ts";
import { isTooMuch, memoryError, picksQueries } from "../common/memory-limit.ts";
import type { Engine, QueryContext } from "../interpreter/context.ts";

/** Watches over `max_memory_usage_for_user`, which all queries of a user that run at the same time have together. */

/** What one query takes. */
interface Share {
	used: number;
	/** `memory_overcommit_ratio_denominator`. The query that is over this the most has to stop. */
	readonly fair: number;
	/** Whether another query can be stopped to make room for this one. */
	readonly picks: boolean;
	isPicked: boolean;
}

export class UserMemory {
	/** The largest limit that any of the queries has had. */
	limit = 0;
	readonly #shares = new Map<QueryContext, Share>();

	/** The memory of the user of a query, or undefined if there is no limit. */
	static of(context: QueryContext): UserMemory | undefined {
		const { root, currentUser } = context;
		const { engine, settings } = root;
		const limit = settings.number("max_memory_usage_for_user");
		let users = memories.get(engine);
		let memory = users?.get(currentUser);
		if (!memory) {
			if (limit === 0) return undefined;
			if (!users) memories.set(engine, (users = new Map()));
			users.set(currentUser, (memory = new UserMemory()));
		}
		memory.limit = Math.max(memory.limit, limit);
		const shares = memory.#shares;
		if (!shares.has(root)) {
			const fair = settings.number("memory_overcommit_ratio_denominator");
			shares.set(root, { used: 0, fair, picks: picksQueries(settings), isPicked: false });
			root.onEnd(() => {
				shares.delete(root);
				if (shares.size === 0) users?.delete(currentUser);
			});
		}
		return memory;
	}

	/** Must be told whenever a query takes or gives back memory. `piece` is what it has taken just now. */
	add({ root }: QueryContext, bytes: number, piece: number): DbError | undefined {
		const share = this.#shares.get(root);
		if (!share) return undefined;
		share.used += bytes;
		let total = 0;
		for (const { used } of this.#shares.values()) total += used;
		if (!isTooMuch(total, this.limit)) return undefined;
		const picked = share.isPicked ? share : share.picks ? this.#pick() : undefined;
		if (picked && picked !== share) {
			picked.isPicked = true;
			return undefined;
		}
		return memoryError(total, piece, this.limit, picked ? "User, picked" : "User");
	}

	/** The query that takes most of what it should. */
	#pick(): Share | undefined {
		const ratio = ({ used, fair }: Share): number => (fair > 0 ? used / fair : 0);
		let picked: Share | undefined;
		for (const share of this.#shares.values()) if (ratio(share) > (picked ? ratio(picked) : 0)) picked = share;
		return picked;
	}
}

const memories = new WeakMap<Engine, Map<string, UserMemory>>();
