import { DbError } from "../../common/errors.ts";
import type { LiteralValue, SettingChange } from "../../parser/ast.ts";
import { ownDiskName } from "../disks/config.ts";
import { configurableStreamSettings, mergeTreeSettings, type SettingRow, streamSettings } from "./settings-list.ts";

const known = new Map<string, SettingRow>();
for (const list of [mergeTreeSettings, streamSettings, configurableStreamSettings]) for (const row of list) known.set(row[0], row);

/** Settings that cannot be changed after the table was made. */
export const readonlySettings: ReadonlySet<string> = new Set([
	"index_granularity",
	"index_granularity_bytes",
	"enable_mixed_granularity_parts",
]);

const partFormatSettings = new Set([
	"min_bytes_for_wide_part",
	"min_rows_for_wide_part",
	"min_bytes_for_compact_part",
	"min_rows_for_compact_part",
]);
/** Settings that say which form new parts have. */
export const isPartFormatSetting = (name: string): boolean => partFormatSettings.has(name);

const unparsed = (text: string): DbError =>
	new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot parse input: expected 'eof' before: '${text}'`);

const targetNames: Record<string, string> = {
	Bool: "bool",
	Float: "float",
	Int64: "long",
	Seconds: "unsigned long",
	Milliseconds: "unsigned long",
};

/** Reads a whole number that may end with a unit: `10M` is 10,000,000 and `10Mi` is 10,485,760. */
function parseSize(text: string, signed: boolean): number {
	if (!signed && text.startsWith("-")) throw new DbError("CANNOT_PARSE_NUMBER", "Unsigned type must not contain '-' symbol");
	const [, digits = "", unit = "", binary = ""] = /^([+-]?\d+)?(?:([kKMGT])(i?))?/.exec(text)!;
	const rest = text.slice(digits.length + unit.length + binary.length);
	if (digits === "" || rest !== "") throw unparsed(digits === "" ? text : rest);
	return Number(digits) * (binary ? 1024 : 1000) ** (unit ? "KMGT".indexOf(unit.toUpperCase()) + 1 : 0);
}

/** Brings the value of a setting into the form in which it is kept: text for `String`, and a number for all else. */
function normalize(type: string, value: LiteralValue): string | number {
	if (type === "String") {
		if (value.type === "string") return value.value;
		if (value.type === "null") return "";
		return String(value.value);
	}
	if (value.type === "null") throw new DbError("CANNOT_CONVERT_TYPE", `Cannot convert NULL to ${targetNames[type] ?? "unsigned long"}`);
	if (value.type === "string") {
		const text = value.value;
		if (type === "Bool") {
			const lower = text.toLowerCase();
			if (lower === "1" || lower === "true") return 1;
			if (lower === "0" || lower === "false") return 0;
			throw new DbError("CANNOT_PARSE_BOOL", `Cannot parse bool from string '${text}'`);
		}
		if (text === "") throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof");
		if (type === "Float") {
			const rest = text.slice(/^[+-]?(\d+\.?\d*([eE][+-]?\d+)?|\.\d+|nan|inf)/.exec(text)?.[0].length ?? 0);
			if (rest !== "") throw unparsed(rest);
			return Number(text);
		}
		return parseSize(text, type === "Int64");
	}
	if (value.type === "bool") return Number(value.value);
	if (value.type === "array" || value.type === "tuple" || value.type === "map") {
		throw new DbError("CANNOT_CONVERT_TYPE", `Cannot convert ${value.type} to ${targetNames[type] ?? "unsigned long"}`);
	}
	const number = Number(value.value);
	if (type === "Bool") return number === 0 ? 0 : 1;
	if (type === "Float") return number;
	const whole = Math.trunc(number);
	return type !== "Int64" && whole < 0 ? whole + 2 ** 64 : whole;
}

export function mergeTreeSettingInfo(name: string): SettingRow | undefined {
	return known.get(name);
}

/** Settings of one table, with defaults for those that nobody set. */
export class StorageSettings {
	readonly #values = new Map<string, string | number>();

	readonly #first: readonly SettingChange[];

	constructor(changes: readonly SettingChange[] = []) {
		this.#first = changes;
		this.apply(changes);
	}

	/** Settings that begin in the same way as these, but have other changes. */
	renew(changes: readonly SettingChange[]): StorageSettings {
		const settings = new StorageSettings(this.#first);
		settings.apply(changes);
		return settings;
	}

	apply(changes: readonly SettingChange[]): void {
		for (const { name, value, functionValue, isDefault } of changes) {
			const row = known.get(name);
			if (!row) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
			if (isDefault) this.#values.delete(name);
			else this.#values.set(name, functionValue ? ownDiskName(functionValue) : normalize(row[1], value));
		}
	}

	reset(name: string): void {
		if (!known.has(name))
			throw new DbError("BAD_ARGUMENTS", `Can't reset setting '${name}' because it doesn't exist for MergeTree engines family`);
		this.#values.delete(name);
	}

	/** Sets a value that is known to fit. */
	set(name: string, value: string | number): void {
		this.#values.set(name, value);
	}

	/** The settings that somebody has set, in the form in which they are kept. */
	get values(): ReadonlyMap<string, string | number> {
		return this.#values;
	}

	string(name: string): string {
		return String(this.#values.get(name) ?? known.get(name)?.[2] ?? "");
	}

	number(name: string): number {
		const value = this.#values.get(name);
		return typeof value === "number" ? value : Number(known.get(name)?.[2]);
	}

	bool(name: string): boolean {
		return this.number(name) !== 0;
	}

	isChanged(name: string): boolean {
		return this.#values.has(name);
	}

	clone(): StorageSettings {
		const copy = new StorageSettings();
		for (const [name, value] of this.#values) copy.set(name, value);
		return copy;
	}

	/** Throws if values do not go together. `poolTasks` is how many merges and mutations can run at once. */
	check(poolTasks: number): void {
		const number = (name: string): number => this.number(name);
		const wrong = (text: string): DbError => new DbError("BAD_ARGUMENTS", text);
		for (const [name, consequence] of [
			["number_of_free_entries_in_pool_to_execute_mutation", "mutations cannot work with these settings"],
			["number_of_free_entries_in_pool_to_lower_max_size_of_merge", "the maximum size of merge will be always lowered"],
		] as const) {
			if (number(name) <= poolTasks) continue;
			throw wrong(
				`The value of '${name}' setting (${number(name)}) (default values are defined in <merge_tree> section of config.xml or the value can be specified per stream in SETTINGS section of CREATE STREAM query) is greater than the value of 'background_pool_size'*'background_merges_mutations_concurrency_ratio' (${poolTasks}) (the value is defined in users.xml for default profile). This indicates incorrect configuration because ${consequence}.`,
			);
		}
		const granularityBytes = number("index_granularity_bytes");
		const leastGranularityBytes = number("min_index_granularity_bytes");
		if (granularityBytes > 0 && granularityBytes < leastGranularityBytes) {
			throw wrong(
				`index_granularity_bytes: ${granularityBytes} is lower than specified min_index_granularity_bytes: ${leastGranularityBytes}`,
			);
		}
		const rebalance = number("min_bytes_to_rebalance_partition_over_jbod");
		const leastRebalance = Math.floor(number("max_bytes_to_merge_at_max_space_in_pool") / 1024);
		if (rebalance > 0 && rebalance < leastRebalance) {
			throw wrong(
				`min_bytes_to_rebalance_partition_over_jbod: ${rebalance} is lower than specified max_bytes_to_merge_at_max_space_in_pool / 150: ${leastRebalance}`,
			);
		}
		for (const [greater, less] of [
			["max_cleanup_delay_period", "cleanup_delay_period"],
			["max_merge_selecting_sleep_ms", "merge_selecting_sleep_ms"],
		] as const) {
			if (number(greater) >= number(less)) continue;
			throw wrong(
				`The value of ${greater} setting (${number(greater)}) must be greater than the value of ${less} setting (${number(less)})`,
			);
		}
		const factor = number("merge_selecting_sleep_slowdown_factor");
		if (factor < 1) {
			throw wrong(`The value of merge_selecting_sleep_slowdown_factor setting (${factor}) cannot be less than 1.0`);
		}
	}
}
