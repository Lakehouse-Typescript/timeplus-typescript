import { DbError } from "../../../common/errors.ts";
import type { Host } from "../../../connectors/host.ts";
import type { QueryContext } from "../../../interpreter/context.ts";

/** Connections of a pool for each server, if nobody says how many. */
export const DEFAULT_POOL_SIZE = 16;

/** The connector of the engine; browsers have none. */
export function networkOf({ engine: { host } }: QueryContext, what: string): Host {
	if (!host) throw new DbError("NOT_IMPLEMENTED", `There is no network to reach ${what} with`);
	return host;
}
