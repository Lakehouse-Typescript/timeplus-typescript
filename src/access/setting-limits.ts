import { DbError } from "../common/errors.ts";
import { findHints, formatNames } from "../common/hints.ts";
import { allSettings, type SettingLimits, type SettingRules, Settings, settingInfo, threadCount } from "../common/settings.ts";
import { changeSetting } from "../interpreter/setting-changes.ts";
import type { LiteralValue, SettingsProfileElement } from "../parser/ast.ts";
import { formatLiteral } from "../parser/index.ts";
import type { SettingsElement, SettingsProfile, Writability } from "./entities.ts";
import type { AccessStorages } from "./storage.ts";

/** Settings profiles, and the limits that they set. */

const wholeTypes = new Set(["UInt64", "Int64", "MaxThreads", "Seconds", "Milliseconds"]);

/** The value of a setting as it is written in a statement. */
export function settingLiteral(setting: string, text: string): LiteralValue {
	const type = settingInfo(setting)?.type ?? "String";
	if (type === "Bool") return { type: "bool", value: text !== "0" };
	if (type === "Float") return { type: "float64", value: Number(text) };
	if (!wholeTypes.has(type)) return { type: "string", value: text };
	const value = BigInt(text);
	return { type: value < 0n ? "int64" : "uint64", value };
}

/** The value that `set` gives a setting. */
export function valueAfter(name: string, set: (settings: Settings) => void): string {
	const settings = new Settings();
	set(settings);
	return currentValue(settings, name);
}

/** The value of a setting, with the number of threads in the place of `auto`. */
function currentValue(settings: Settings, name: string): string {
	const text = settings.string(name);
	return settingInfo(name)?.type === "MaxThreads" && !/^[1-9]/.test(text) ? String(threadCount()) : text;
}

/** An element of `SETTINGS a = 1 MIN 0, PROFILE b` with the id of the profile and values as settings have them. */
export function castElement(element: SettingsProfileElement, idOf: (profile: string) => string): SettingsElement {
	const { parentProfile, setting, value, min, max, writability } = element;
	if (parentProfile !== undefined) return { parent: idOf(parentProfile) };
	const cast = (literal: LiteralValue | undefined) =>
		literal && literal.type !== "null" ? valueAfter(setting!, (settings) => changeSetting(settings, setting!, literal)) : undefined;
	return { setting: setting!, value: cast(value), min: cast(min), max: cast(max), writability };
}

/** Profiles may have a value for this name, which is no setting. It has no effect. */
export const isIgnored = (setting: string): boolean => setting === "allow_backup";

/** What the configuration says about settings. */
export interface SettingOptions {
	/** Settings whose names start like this may be made up by users. */
	readonly customPrefixes: readonly string[];
	/** Whether the limit of a later profile takes the place of an earlier one; otherwise both count. */
	readonly replacesLimits: boolean;
}

export function checkSettingName(name: string, { customPrefixes }: SettingOptions): void {
	if (settingInfo(name) || customPrefixes.some((prefix) => name.startsWith(prefix))) return;
	const prefixes = customPrefixes.join("' or '");
	throw new DbError(
		"UNKNOWN_SETTING",
		prefixes === ""
			? `Unknown setting ${name}`
			: `Setting ${name} is neither a builtin setting nor started with the prefix '${prefixes}' registered for user-defined settings`,
	);
}

export interface Limit {
	readonly min?: string | undefined;
	readonly max?: string | undefined;
	readonly writability: Writability;
}

type Limits = ReadonlyMap<string, Limit>;

/** Settings and limits of one or more profiles, with those of the profiles that these name. */
export interface ProfileSum {
	/** The profiles that were asked for by name. */
	readonly profiles: readonly string[];
	/** All profiles that count. */
	readonly enabled: readonly string[];
	readonly changes: readonly (readonly [name: string, value: string])[];
	readonly limits: Limits;
}

/** Without all but the last of each. */
export const keepLast = (ids: readonly string[]): string[] => ids.filter((id, i) => ids.lastIndexOf(id) === i);

/** Adds up elements, the last first, because a profile that occurs more than once only counts at its last place. */
export function sumOf(
	elements: readonly SettingsElement[],
	profiles: readonly string[],
	profileOf: (id: string) => SettingsProfile | undefined,
): ProfileSum {
	const enabled: string[] = [];
	const settings: SettingsElement[] = [];
	const left = [...elements];
	for (let element = left.pop(); element; element = left.pop()) {
		const { parent } = element;
		if (parent === undefined) {
			settings.push(element);
			continue;
		}
		const profile = enabled.includes(parent) ? undefined : profileOf(parent);
		if (!profile) continue;
		left.push(...profile.settings);
		enabled.push(parent);
	}
	settings.reverse();
	enabled.reverse();
	const changes: [string, string][] = [];
	const limits = new Map<string, Limit>();
	for (const { setting = "", value, min, max, writability } of settings) {
		if (isIgnored(setting)) continue;
		if (value !== undefined) changes.push([setting, value]);
		if (min === undefined && max === undefined && !writability) continue;
		const name = settingInfo(setting)?.name ?? setting;
		const before = limits.get(name);
		limits.set(name, { min: min ?? before?.min, max: max ?? before?.max, writability: writability ?? "writable" });
	}
	return { profiles: keepLast(profiles), enabled, changes, limits };
}

/** Puts the limits of a profile on top of those that count already. */
function join(before: Limits, more: Limits, { replacesLimits }: SettingOptions): Limits {
	const joined = new Map(before);
	for (const [name, limit] of more) {
		const old = joined.get(name);
		if (replacesLimits || !old) {
			joined.set(name, limit);
			continue;
		}
		const writability = limit.writability === "const" ? "const" : old.writability;
		joined.set(name, { min: limit.min ?? old.min, max: limit.max ?? old.max, writability });
	}
	return joined;
}

function isLess(name: string, a: string, b: string): boolean {
	const type = settingInfo(name)?.type ?? "String";
	if (type === "Float" || type === "Bool") return Number(a) < Number(b);
	return wholeTypes.has(type) ? BigInt(a) < BigInt(b) : a < b;
}

/** What the profiles of a user allow in their settings. */
export class ProfileRules implements SettingRules {
	readonly #storages: AccessStorages;
	readonly #options: SettingOptions;
	readonly #limits: Limits;
	/** The ids of the profiles that the user or `profile = …` asked for. */
	readonly current: readonly string[];
	readonly enabled: readonly string[];

	constructor(storages: AccessStorages, options: SettingOptions, sum: ProfileSum, before?: ProfileRules) {
		this.#storages = storages;
		this.#options = options;
		this.#limits = before ? join(before.#limits, sum.limits, options) : sum.limits;
		this.current = sum.profiles;
		this.enabled = keepLast([...(before?.enabled ?? []), ...sum.enabled]);
	}

	check(settings: Settings, name: string, set: (settings: Settings) => void): void {
		if (name === "profile") return;
		try {
			checkSettingName(name, this.#options);
		} catch (error) {
			const hints = findHints(
				name,
				Array.from(allSettings(), (setting) => setting.name),
			);
			throw error instanceof DbError && hints.length > 0 ? error.addMessage(`Maybe you meant ${formatNames(hints)}`) : error;
		}
		const value = valueAfter(name, set);
		if (settings.has(name) && value === currentValue(settings, name)) return;
		this.#checkValue(settings, name, value);
	}

	limitsOf(settings: Settings, given: string): SettingLimits {
		const name = settingInfo(given)?.name ?? given;
		if (this.#refusal(settings, name)) return { isConst: true };
		const { min, max, writability } = this.#limits.get(name) ?? {};
		return { min, max, isConst: writability === "const" };
	}

	/** Why the setting cannot be changed at all in this mode. */
	#refusal(settings: Settings, name: string): DbError | undefined {
		if (name === "allow_ddl" && !settings.bool("allow_ddl")) {
			return new DbError("QUERY_IS_PROHIBITED", "Cannot modify 'allow_ddl' setting when DDL queries are prohibited for the user");
		}
		const level = settings.number("readonly");
		if (level > 1 && name === "readonly") return new DbError("READONLY", "Cannot modify 'readonly' setting in readonly mode");
		if (level !== 1 || this.#limits.get(name)?.writability === "changeable_in_readonly") return undefined;
		return new DbError("READONLY", `Cannot modify '${name}' setting in readonly mode`);
	}

	#checkValue(settings: Settings, given: string, value: string): void {
		const name = settingInfo(given)?.name ?? given;
		const refusal = this.#refusal(settings, name);
		if (refusal) throw refusal;
		const limit = this.#limits.get(name);
		if (!limit) return;
		const refuse = (text: string) => new DbError("SETTING_CONSTRAINT_VIOLATION", `Setting ${name} ${text}`);
		const { min, max, writability } = limit;
		const isEmpty = min !== undefined && max !== undefined && isLess(name, max, min);
		if (writability === "const" || isEmpty) throw refuse("should not be changed");
		const shown = (text: string) => formatLiteral(settingLiteral(name, text));
		if (min !== undefined && isLess(name, value, min)) throw refuse(`shouldn't be less than ${shown(min)}`);
		if (max !== undefined && isLess(name, max, value)) throw refuse(`shouldn't be greater than ${shown(max)}`);
	}

	/** Nobody may give others settings that they could not have themselves. */
	checkElements(settings: Settings, elements: readonly SettingsElement[]): void {
		for (const { setting, value, min, max, writability = "writable" } of elements) {
			if (setting === undefined || isIgnored(setting)) continue;
			for (const text of [value, min, max]) if (text !== undefined) this.check(settings, setting, (other) => other.set(setting, text));
			const name = settingInfo(setting)?.name ?? setting;
			if (writability !== "const" && this.#limits.get(name)?.writability === "const") {
				throw new DbError("SETTING_CONSTRAINT_VIOLATION", `Setting ${name} should not be changed`);
			}
		}
	}

	useProfile(settings: Settings, name: string): void {
		try {
			const id = this.#storages.idOf("settings_profile", name);
			const sum = sumOf([{ parent: id }], [id], (id) => this.#storages.read("settings_profile", id));
			for (const [name, value] of sum.changes) this.check(settings, name, (other) => other.set(name, value));
			for (const [name, value] of sum.changes) settings.set(name, value);
			settings.rules = new ProfileRules(this.#storages, this.#options, sum, this);
		} catch (error) {
			throw error instanceof DbError ? error.addMessage(`, while trying to set settings profile ${name}`) : error;
		}
	}
}
