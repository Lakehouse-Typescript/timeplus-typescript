import { DbError } from "../../common/errors.ts";
import type { Session } from "../../interpreter/context.ts";
import type { HttpExchange } from "./exchange.ts";
import type { Form } from "./form.ts";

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

function timeoutOf(form: Form, option: (key: string) => string | undefined): number {
	const given = form.get("session_timeout");
	if (given === undefined) return Number(option("default_session_timeout") ?? 60);
	if (!/^\+?\d+$/.test(given)) throw new DbError("INVALID_SESSION_TIMEOUT", `Invalid session timeout: '${given}'`);
	const most = Number(option("max_session_timeout") ?? 3600);
	if (Number(given) <= most) return Number(given);
	throw new DbError(
		"INVALID_SESSION_TIMEOUT",
		`Session timeout '${given}' is larger than max_session_timeout: ${most}. Maximum session timeout could be modified in configuration file.`,
	);
}

/** The session that a request goes on with if it names one, or else the new one. */
export function sessionOf({ core, sessions }: HttpExchange, form: Form, fresh: Session): { session: Session; release(): void } {
	const id = form.get("session_id");
	if (id === undefined) {
		fresh.isPassing = true;
		return { session: fresh, release: () => undefined };
	}
	const seconds = timeoutOf(form, (key) => core.option(key));
	return sessions.take(id, fresh, seconds, form.get("session_check") === "1");
}
