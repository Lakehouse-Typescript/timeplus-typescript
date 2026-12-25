import { DbError } from "../common/errors.ts";
import type { PlanRun } from "../processors/run.ts";
import { execModeOf, parseCheckpointSettings, type QueryCheckpoints } from "../streaming/checkpoints/index.ts";
import type { QueryContext } from "./context.ts";

/** Queries that go on where they were after a restart: `SUBSCRIBE TO …`, `RECOVER FROM …` and the setting `exec_mode`. */

/** Throws if a query cannot be one of these. */
export function checkExecMode(streaming: boolean, { settings }: QueryContext): void {
	if (streaming || execModeOf(settings) === "normal") return;
	throw new DbError("NOT_IMPLEMENTED", "SUBSCRIBE can only work with streaming query");
}

export interface ResumableOptions {
	/** The text that is run again by `RECOVER FROM …`. */
	readonly text?: string;
	/** Writes down all that the query has given so far. */
	readonly flush?: () => void | Promise<void>;
	/** Milliseconds that a last checkpoint may take when the engine stops. Clients that do not read must not hold it up for long. */
	readonly patience?: number;
}

/** Saves the states of the query from time to time if it wants that, and brings back those of an earlier run. */
export function keepStates(run: PlanRun, context: QueryContext, options: ResumableOptions = {}): QueryCheckpoints | undefined {
	const { settings, engine, queryId, abort } = context;
	const mode = execModeOf(settings);
	const interval = settings.number("checkpoint_interval");
	if (mode === "normal") return undefined;
	const { text = context.text, flush, patience = 1000 } = options;
	const settingsText = settings.string("checkpoint_settings");
	try {
		const parsed = parseCheckpointSettings(settingsText);
		return engine.checkpoints.register({
			run,
			id: queryId,
			text,
			mode,
			settings: parsed,
			settingsText,
			interval: interval === 0 ? parsed.interval : interval,
			flush,
			patience,
			cancel: (error) => abort.abort(error),
		});
	} catch (error) {
		run.close();
		throw error;
	}
}
