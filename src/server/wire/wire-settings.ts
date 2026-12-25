import type { ByteWriter } from "../../common/bytes.ts";
import { settingInfo } from "../../common/settings.ts";
import type { ByteInput } from "./byte-input.ts";

/** A setting as it is sent: names and values are byte strings. */
export interface WireSetting {
	readonly name: string;
	readonly value: string;
	/** A server that does not know the setting must not go on without it. */
	readonly isImportant?: boolean;
	/** Not a setting of the server but of the user; the value is written as a literal. */
	readonly isCustom?: boolean;
}

const IMPORTANT = 1;
const CUSTOM = 2;

/** Settings that change results. */
export const importantSettings: ReadonlySet<string> = new Set([
	"any_join_distinct_right_table_keys",
	"distributed_product_mode",
	"extremes",
	"force_aggregation_in_order",
	"format_display_secrets_in_show_and_select",
	"input_format_defaults_for_omitted_fields",
	"join_any_take_last_row",
	"join_use_nulls",
	"totals_mode",
]);

export function writeSettings(output: ByteWriter, settings: Iterable<WireSetting>): void {
	for (const { name, value, isImportant, isCustom } of settings) {
		output.string(name);
		output.varUInt(isCustom ? CUSTOM : isImportant ? IMPORTANT : 0);
		output.string(value);
	}
	output.string("");
}

export async function readSettings(input: ByteInput): Promise<WireSetting[]> {
	const settings: WireSetting[] = [];
	for (;;) {
		const name = await input.string();
		if (name === "") return settings;
		const flags = await input.varUInt();
		const value = await input.string();
		settings.push({ name, value, isImportant: (flags & IMPORTANT) !== 0, isCustom: (flags & CUSTOM) !== 0 });
	}
}

const countTypes: ReadonlySet<string> = new Set(["Bool", "UInt64", "MaxThreads", "Seconds", "Milliseconds"]);

/** The settings of clients older than `settingsAsStrings`, such as the JDBC driver, which send numbers as numbers. */
export async function readTypedSettings(input: ByteInput): Promise<WireSetting[]> {
	const settings: WireSetting[] = [];
	for (;;) {
		const name = await input.string();
		if (name === "") return settings;
		const type = settingInfo(name)?.type ?? "String";
		if (type === "Int64") {
			const count = await input.varUInt();
			settings.push({ name, value: String(count % 2 === 0 ? count / 2 : -(count + 1) / 2) });
		} else if (countTypes.has(type)) {
			const count = await input.varUInt();
			settings.push({ name, value: count < 2 ** 64 ? BigInt(count).toString() : "18446744073709551615" });
		} else settings.push({ name, value: await input.string() });
	}
}
