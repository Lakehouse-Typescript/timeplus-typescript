import type { Settings } from "../../common/settings.ts";
import { Throttler } from "../../common/throttler.ts";
import type { Engine, QueryContext } from "../../interpreter/context.ts";

/** How fast queries may talk to other servers. */

interface Shared {
	/** `max_network_bandwidth_for_all_users` */
	total?: Throttler | undefined;
	/** `max_network_bandwidth_for_user` */
	readonly users: Map<string, Throttler>;
}

const shared = new WeakMap<Engine, Shared>();

function sharedOf(engine: Engine): Shared {
	let found = shared.get(engine);
	if (!found) shared.set(engine, (found = { users: new Map() }));
	return found;
}

/** The limits of a user last for as long as the user has any queries. */
function throttlerOfUser(context: QueryContext): Throttler | undefined {
	const { engine, settings, currentUser, root } = context;
	const forUser = settings.number("max_network_bandwidth_for_user");
	const forAll = settings.number("max_network_bandwidth_for_all_users");
	if (forUser === 0 && forAll === 0) return undefined;
	const limits = sharedOf(engine);
	if (forAll > 0) limits.total ??= new Throttler({ speed: forAll });
	let own = limits.users.get(currentUser);
	if (!own && forUser > 0) {
		own = new Throttler({ speed: forUser, parent: limits.total });
		limits.users.set(currentUser, own);
	}
	root.onEnd(() => {
		const others = [...engine.queries.values()].filter((query) => query !== root);
		if (!others.some((query) => query.currentUser === currentUser)) limits.users.delete(currentUser);
		if (others.length === 0) limits.total = undefined;
	});
	return own ?? limits.total;
}

function throttlerOfQuery(settings: Settings, message: string, parent?: Throttler): Throttler | undefined {
	const speed = settings.number("max_network_bandwidth");
	const most = settings.number("max_network_bytes");
	return speed > 0 || most > 0 ? new Throttler({ speed, most, message, parent }) : parent;
}

/** What limits the bytes that a query exchanges with other servers. */
export const readingThrottler = (context: QueryContext): Throttler | undefined =>
	throttlerOfQuery(context.settings, "Limit for bytes to send or receive over network exceeded.", throttlerOfUser(context));

/** The same for an `INSERT`. */
export const insertingThrottler = ({ settings }: QueryContext): Throttler | undefined =>
	throttlerOfQuery(settings, "Network bandwidth limit for a query exceeded.");
