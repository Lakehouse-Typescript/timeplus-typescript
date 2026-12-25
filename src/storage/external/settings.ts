import { bytesToString } from "../../common/bstr.ts";
import { DbError, SystemError } from "../../common/errors.ts";
import { valueFromConstant, valueFromText } from "../../common/setting-values.ts";
import { settingInfo } from "../../common/settings.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { changeSetting, settingText } from "../../interpreter/setting-changes.ts";
import type { LiteralValue, SettingChange } from "../../parser/ast.ts";
import { changeFormatSettings, type FormatSettings, formatSettingsFrom } from "../../serialization/index.ts";
import { isFormatSetting } from "../storage-settings.ts";
import { externalStreamSettings, externalTableSettings } from "./settings-list.ts";

/** The settings of external streams and tables: from the query, then from a file, then from a named collection. */

const skipsUnknown = "input_format_skip_unknown_fields";

type Known = ReadonlyMap<string, { readonly type: string; readonly value: string }>;

/** The role that whoever asks S3 takes on first. Proton knows these two only in its configuration. */
const more: typeof externalStreamSettings = [
	["role_arn", "String", ""],
	["role_session_name", "String", ""],
];
const known = (rows: typeof externalStreamSettings): Known =>
	new Map([...rows, ...more].map(([name, type, value]) => [name, { type, value }]));
const ownSettings: Readonly<Record<"stream" | "table", Known>> = {
	stream: known(externalStreamSettings),
	table: known(externalTableSettings),
};

export class ExternalSettings {
	readonly #known: Known;
	readonly #values = new Map<string, string>();

	constructor(kind: "stream" | "table") {
		this.#known = ownSettings[kind];
	}

	#type(name: string): string | undefined {
		return this.#known.get(name)?.type ?? (isFormatSetting(name) ? settingInfo(name)?.type : undefined);
	}

	has(name: string): boolean {
		return this.#type(name) !== undefined;
	}

	set(name: string, value: string): void {
		const type = this.#type(name);
		if (type === undefined) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
		this.#values.set(name, valueFromText(type, value));
	}

	/** The value as it stands in a query. */
	setLiteral(name: string, value: LiteralValue): void {
		const type = this.#type(name);
		if (type === undefined) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
		switch (value.type) {
			case "null":
				this.#values.set(name, valueFromConstant(type, { type: "null", value: undefined }));
				break;
			case "bool":
			case "uint64":
			case "int64":
			case "float64":
				this.#values.set(name, valueFromConstant(type, value));
				break;
			default:
				this.set(name, settingText(value));
		}
	}

	isChanged(name: string): boolean {
		return this.#values.has(name);
	}

	string(name: string): string {
		return this.#values.get(name) ?? this.#known.get(name)?.value ?? settingInfo(name)?.value ?? "";
	}

	number(name: string): number {
		return Number(this.string(name));
	}

	bool(name: string): boolean {
		return this.string(name) === "1";
	}

	/** Values from a file with lines such as `name = value`, for settings that the query does not have. */
	loadFile(path: string, context: QueryContext): void {
		const { host } = context.engine;
		const full = host?.fullPath(path);
		if (!host || full === undefined || !host.files.exists(full)) throw new SystemError(2, `File not found: ${path}`);
		for (const [name, value] of parseProperties(bytesToString(host.files.read(full)))) {
			if (!this.has(name)) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
			if (!this.isChanged(name)) this.set(name, value);
		}
	}

	/** Values from a named collection. Those of the query stay if the collection lets them. */
	loadCollection(name: string, context: QueryContext, asker = context): void {
		const { engine, settings } = context;
		if (!asker.internal) engine.access?.checkNamedCollection?.(name, asker);
		const byDefault = settings.bool("allow_named_collection_override_by_default");
		for (const [key, { value, overridable }] of engine.namedCollections.get(name).entries) {
			if (!this.isChanged(key)) this.set(key, value);
			else if (!(overridable ?? byDefault)) throw new DbError("BAD_ARGUMENTS", `Override not allowed for '${key}'`);
		}
	}

	/** The file and the collection that the settings name, if `asker` may use it. */
	loadOthers(context: QueryContext, asker = context): void {
		const file = this.string("config_file");
		if (file) this.loadFile(file, context);
		const collection = this.string("named_collection");
		if (collection) this.loadCollection(collection, context, asker);
	}

	/** Those for formats: what the query says goes before what stands here. */
	formatSettings(context: QueryContext): FormatSettings {
		const settings = context.settings.clone();
		if (!settings.isChanged(skipsUnknown)) settings.set(skipsUnknown, "1");
		for (const [name, value] of this.#values) if (isFormatSetting(name) && !settings.isChanged(name)) settings.set(name, value);
		return formatSettingsFrom(settings);
	}

	/** The same for messages, whose schemas can be those of a topic. */
	messageSettings(context: QueryContext): FormatSettings {
		const strategy = this.string("subject_name_strategy");
		const isOfTopic = strategy === "" || strategy === "TopicNameStrategy";
		const name = isOfTopic ? "value" : this.string("schema_subject_name");
		if (name === "") throw new DbError("BAD_ARGUMENTS", `schema_subject_name must be provided when using ${strategy}`);
		const subject = isOfTopic || strategy === "TopicRecordNameStrategy" ? `${this.string("topic")}-${name}` : name;
		return changeFormatSettings(this.formatSettings(context), {
			avro: { allowsMissing: true },
			registry: { subject, hasOneSchema: !isOfTopic },
		});
	}
}

/** Settings of an external stream. `http_header_…` can have any name; {@link headerSettings} has them. */
export function streamSettings(changes: readonly SettingChange[], context: QueryContext): ExternalSettings {
	const settings = new ExternalSettings("stream");
	for (const { name, value } of changes) {
		if (settings.has(name)) settings.setLiteral(name, value);
		else if (!name.startsWith("http_header_")) {
			throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}: for storage ExternalStream`);
		}
	}
	settings.loadOthers(context);
	return settings;
}

/**
 * Settings of an external table. Settings of a query for S3 can stand between them, and are changed in `context`, which is that of the
 * table. `asker` is the query that makes the table.
 */
export function tableSettings(changes: readonly SettingChange[], context: QueryContext, asker: QueryContext): ExternalSettings {
	const settings = new ExternalSettings("table");
	for (const { name, value } of changes) {
		if (name.startsWith("s3_") && context.settings.has(name)) changeSetting(context.settings, name, value);
		else if (settings.has(name)) settings.setLiteral(name, value);
		else throw new DbError("INVALID_SETTING_VALUE", `Unknow settings '${name}'`);
	}
	settings.loadOthers(context, asker);
	return settings;
}

/** Headers of requests over HTTP: `http_header_X_Key = 'v'` stands for `X-Key: v`. */
export function headerSettings(changes: readonly SettingChange[]): [string, string][] {
	const prefix = "http_header_";
	return changes.flatMap(({ name, value }): [string, string][] =>
		name.startsWith(prefix) ? [[name.slice(prefix.length), settingText(value)]] : [],
	);
}

const escapes: Readonly<Record<string, string>> = { t: "\t", r: "\r", n: "\n", f: "\f" };

/** Reads `name = value` and `name: value`, with comments behind `#` and `!`; `\` stands before what is meant as it is. */
function parseProperties(text: string): Map<string, string> {
	const found = new Map<string, string>();
	const lines = text.replace(/\\\r?\n/g, "").split(/\r?\n/);
	for (const line of lines) {
		const plain = line.trimStart();
		if (plain === "" || plain.startsWith("#") || plain.startsWith("!")) continue;
		const [, key = "", value = ""] = /^([^=:]*)(?:[=:](.*))?$/.exec(plain) ?? [];
		found.set(
			key.trim(),
			value
				.trimStart()
				.replace(/\\(.?)/g, (_, letter: string) => escapes[letter] ?? letter)
				.trim(),
		);
	}
	return found;
}
