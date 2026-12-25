import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";

/** What `checkpoint_settings` says: `type=file;interval=5;…`. */
export interface CheckpointSettings {
	/** Seconds between checkpoints; 0 leaves it to the engine. */
	readonly interval: number;
	/** Save only how far the sources have read. */
	readonly offsetsOnly: boolean;
}

const types = ["auto", "file", "rocks"];
const replicationTypes = ["auto", "local_file_system", "nativelog", "shared"];

const wrong = (message: string): DbError => new DbError("INVALID_SETTING_VALUE", message);

function checkChoice(value: string | undefined, choices: readonly string[], what: string): void {
	if (value === undefined || choices.includes(value)) return;
	throw wrong(`Unknown checkpoint ${what} '${value}', expected one of ${choices.map((choice) => `'${choice}'`).join(", ")}`);
}

function readSwitch(value: string | undefined, name: string): boolean {
	if (value === undefined) return false;
	if (value === "") throw wrong(`Invalid checkpoint setting '${name}': empty value`);
	if (/^[01]/.test(value)) return value.startsWith("1");
	if (/^(true|yes|on|enabled?)$/i.test(value)) return true;
	if (/^(false|no|off|disabled?)$/i.test(value)) return false;
	throw wrong(`Invalid setting '${name}': Cannot parse bool`);
}

export function parseCheckpointSettings(text: string): CheckpointSettings {
	const values = new Map<string, string>();
	for (const pair of text.split(";")) {
		const at = pair.indexOf("=");
		const key = pair.slice(0, Math.max(at, 0)).trim();
		if (key) values.set(key, pair.slice(at + 1).trim());
	}
	checkChoice(values.get("type"), types, "type");
	// The old name of `replication_type`.
	checkChoice(values.get("replication_type") ?? values.get("storage_type"), replicationTypes, "replication type");
	const interval = values.get("interval") ?? "0";
	if (!/^\d+/.test(interval)) throw wrong(`Invalid setting 'interval': ${interval}`);
	readSwitch(values.get("async"), "async");
	readSwitch(values.get("incremental"), "incremental");
	return { interval: Number.parseInt(interval, 10), offsetsOnly: readSwitch(values.get("offsets_only"), "offsets_only") };
}

export type ExecMode = "normal" | "subscribe" | "recover";

export const execModeOf = (settings: Settings): ExecMode => settings.string("exec_mode") as ExecMode;

/** What holds for all queries. Times are in seconds. */
export interface CheckpointLimits {
	/** Between checkpoints of a query that does not say it itself; 0 lets the size of the states decide with the next three. */
	readonly wanted: number;
	readonly interval: number;
	/** For a query of which only the sources have a state. */
	readonly lightInterval: number;
	/** For states of more than `heavySize` bytes. */
	readonly heavyInterval: number;
	readonly heavySize: number;
	/** After which the states of a query that nobody runs any more are removed. */
	readonly unusedTime: number;
	/** Between looks for such states. */
	readonly unusedCheck: number;
}

export const usualCheckpointLimits: CheckpointLimits = {
	wanted: 0,
	interval: 60,
	lightInterval: 5,
	heavyInterval: 900,
	heavySize: 500 * 1024 * 1024,
	unusedTime: 7 * 24 * 3600,
	unusedCheck: 2 * 3600,
};

export interface IntervalFacts {
	/** Seconds that somebody asked for, or 0. */
	readonly wanted: number;
	/** Only the sources have a state. */
	readonly isLight: boolean;
	/** Bytes of the last checkpoint. */
	readonly size: number;
	/** Milliseconds that it took. */
	readonly duration: number;
}

/** Milliseconds until the next checkpoint. A query must not be busy with them for more than a hundredth of its time or so. */
export function checkpointDelay({ wanted, isLight, size, duration }: IntervalFacts, limits: CheckpointLimits): number {
	const least = (duration / 100) * 1000;
	if (wanted > 0) return Math.max(wanted * 1000, least);
	const seconds = size > limits.heavySize ? limits.heavyInterval : isLight ? limits.lightInterval : limits.interval;
	// Queries that were started together should not all write at the same time.
	return Math.max(seconds * 1000 * (0.9 + Math.random() * 0.2), least);
}
