import { DbError } from "./errors.ts";
import type { FormatServices } from "./format-services.ts";
import { type SettingConstant, valueFromConstant, valueFromText } from "./setting-values.ts";
import { settingAliases, settingsList } from "./settings-list.ts";

export interface SettingInfo {
	name: string;
	type: string;
	/** Default, as text. */
	value: string;
	description: string;
}

const known = new Map<string, SettingInfo>(
	settingsList.map(([name, type, value, description]) => [name, { name, type, value, description }]),
);

const positions = new Map([...known.keys()].map((name, i) => [name, i]));

for (const [alias, name] of Object.entries(settingAliases)) known.set(alias, known.get(name)!);

export function settingInfo(name: string): SettingInfo | undefined {
	return known.get(name);
}

function infoOf(name: string): SettingInfo {
	const info = known.get(name);
	if (!info) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
	return info;
}

export function allSettings(): Iterable<SettingInfo> {
	return new Set(known.values());
}

/** How many threads the machine runs at once: the meaning of `max_threads = auto`. */
export function threadCount(): number {
	const { navigator } = globalThis as { navigator?: { hardwareConcurrency?: number } };
	return navigator?.hardwareConcurrency ?? 1;
}

/** The smallest and the largest value that a setting may have, as texts, and whether it may be changed at all. */
export interface SettingLimits {
	readonly min?: string | undefined;
	readonly max?: string | undefined;
	readonly isConst?: boolean;
}

/** What a user may set. */
export interface SettingRules {
	/** Throws unless the setting may get a value on top of the others. `set` gives it that value in some settings. */
	check(settings: Settings, name: string, set: (settings: Settings) => void): void;
	/** Which values the setting may have, as `system.settings` tells it. */
	limitsOf(settings: Settings, name: string): SettingLimits;
	/** Carries out `profile = '…'`, which brings settings and rules of its own. */
	useProfile(settings: Settings, name: string): void;
}

/** Values of settings: those that were changed, on top of the defaults. */
export class Settings {
	/** Absent if everything may be set. Copies have the same. */
	rules: SettingRules | undefined;
	/** What formats need from outside. Copies have the same. */
	services: FormatServices | undefined;
	readonly #changed: Map<string, string>;
	/** Names of settings that somebody has set back to the default. */
	readonly #reset: Set<string>;

	constructor(changed?: Iterable<readonly [string, string]>, reset?: Iterable<string>) {
		this.#changed = new Map(changed);
		this.#reset = new Set(reset);
	}

	/** Sets a value from its text. */
	set(name: string, value: string): void {
		const info = infoOf(name);
		this.#changed.set(info.name, valueFromText(info.type, value));
	}

	/** Sets a value from a constant of a query that is not a text. */
	setConstant(name: string, constant: SettingConstant): void {
		const info = infoOf(name);
		this.#changed.set(info.name, valueFromConstant(info.type, constant));
	}

	/** Sets a value of a setting that nobody knows but the user. */
	setCustom(name: string, value: string): void {
		this.#changed.set(name, value);
	}

	/**
	 * Sets values that a user gives as text, if the user may do that. The last value of a name counts, and none that the settings
	 * have already.
	 */
	change(values: Iterable<readonly [name: string, value: string]>): void {
		const { rules } = this;
		const changes = [...new Map(values)].filter(([name, value]) => {
			const type = known.get(name)?.type;
			return type === undefined || valueFromText(type, value) !== this.string(name);
		});
		if (rules) for (const [name, value] of changes) rules.check(this, name, (settings) => settings.set(name, value));
		for (const [name, value] of changes) {
			if (rules && name === "profile") rules.useProfile(this, value);
			else this.set(name, value);
		}
	}

	/** Goes back to the default. */
	reset(name: string): void {
		if (!known.has(name) && !this.#changed.has(name)) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
		const own = known.get(name)?.name ?? name;
		this.#changed.delete(own);
		this.#reset.add(own);
	}

	/** The value as text. */
	string(name: string): string {
		const changed = this.#changed.get(name);
		if (changed !== undefined) return changed;
		const info = known.get(name);
		if (!info) return "";
		return (info.name === name ? undefined : this.#changed.get(info.name)) ?? info.value;
	}

	number(name: string): number {
		const value = Number(this.string(name));
		return value || known.get(name)?.type !== "MaxThreads" ? value : threadCount();
	}

	bool(name: string): boolean {
		const value = this.string(name);
		return value !== "0" && value !== "";
	}

	has(name: string): boolean {
		return known.has(name) || this.#changed.has(name);
	}

	isChanged(name: string): boolean {
		return this.#changed.has(known.get(name)?.name ?? name);
	}

	/** Whether the default was asked for by name. */
	isReset(name: string): boolean {
		return this.#reset.has(known.get(name)?.name ?? name);
	}

	/** Names and values that were set. */
	changes(): ReadonlyMap<string, string> {
		return this.#changed;
	}

	/** What {@link changes} has, in the order of the list of all settings. Those that only the user knows come last. */
	orderedChanges(): ReadonlyMap<string, string> {
		const position = (name: string): number => positions.get(name) ?? positions.size;
		return new Map([...this.#changed].sort(([a], [b]) => position(a) - position(b)));
	}

	clone(): Settings {
		const copy = new Settings(this.#changed, this.#reset);
		copy.rules = this.rules;
		copy.services = this.services;
		return copy;
	}
}
