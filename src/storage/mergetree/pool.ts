import type { Engine } from "../../interpreter/context.ts";

/** How much is done to the parts of all tables at once, as the configuration of the server says. */

const usualThreads = 16;
const usualRatio = 2;

function positive({ serverSettings }: Pick<Engine, "serverSettings">, name: string, usual: number): number {
	const value = Number(serverSettings?.get(name));
	return value > 0 ? value : usual;
}

/** The most threads for merges. */
export const poolThreads = (engine: Pick<Engine, "serverSettings">): number =>
	Math.max(1, Math.trunc(positive(engine, "background_pool_size", usualThreads)));

/** How many merges and mutations can run at once. */
export const poolTasks = (engine: Pick<Engine, "serverSettings">): number =>
	Math.max(1, Math.trunc(poolThreads(engine) * positive(engine, "background_merges_mutations_concurrency_ratio", usualRatio)));
