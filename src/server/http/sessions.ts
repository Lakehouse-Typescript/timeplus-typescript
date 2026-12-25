import { DbError } from "../../common/errors.ts";
import type { Session } from "../../interpreter/context.ts";

interface NamedSession {
	readonly session: Session;
	timeout: number;
	isUsed: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

/** The sessions of requests with a `session_id`. Every user has names of their own. */
export class NamedSessions {
	readonly #sessions = new Map<string, NamedSession>();

	/** Takes the session with an id, or the new one that is given. Nobody else can use it until it is released. */
	take(id: string, fresh: Session, seconds: number, mustExist: boolean): { session: Session; release(): void } {
		const key = `${fresh.user}\0${id}`;
		let named = this.#sessions.get(key);
		if (!named) {
			if (mustExist) throw new DbError("SESSION_NOT_FOUND", `Session ${id} not found`);
			named = { session: fresh, timeout: seconds, isUsed: false };
			this.#sessions.set(key, named);
		} else if (named.isUsed) throw new DbError("SESSION_IS_LOCKED", `Session ${id} is locked by a concurrent client`);
		clearTimeout(named.timer);
		named.isUsed = true;
		const own = named;
		return {
			session: own.session,
			release: () => {
				if (!own.isUsed) return;
				own.isUsed = false;
				own.timer = setTimeout(() => this.#sessions.delete(key), own.timeout * 1000 + 1000);
				own.timer.unref();
			},
		};
	}

	/** Forgets all sessions. */
	clear(): void {
		for (const { timer } of this.#sessions.values()) clearTimeout(timer);
		this.#sessions.clear();
	}
}
