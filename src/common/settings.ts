import { DbError } from "./errors.ts";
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

for (const [alias, name] of Object.entries(settingAliases)) known.set(alias, known.get(name)!);

export function settingInfo(name: string): SettingInfo | undefined {
	return known.get(name);
}

export function allSettings(): Iterable<SettingInfo> {
	return new Set(known.values());
}

const unsignedTypes = new Set(["UInt64", "MaxThreads", "Seconds", "Milliseconds"]);

/** Brings the text of a value into the form in which settings are kept, or throws. */
function normalize(info: SettingInfo, text: string): string {
	if (info.type === "Bool") {
		const lower = text.toLowerCase();
		if (lower === "1" || lower === "true") return "1";
		if (lower === "0" || lower === "false") return "0";
		if (/^\d+$/.test(text)) return "1";
		throw new DbError("CANNOT_PARSE_BOOL", `Cannot parse bool from string '${text}'`);
	}
	if (info.type === "MaxThreads" && /^(auto|'auto.*)$/.test(text)) return "0";
	if (unsignedTypes.has(info.type)) {
		const suffixed = /^(\d+)([KMGT])i?$/i.exec(text);
		if (suffixed) {
			const power = "KMGT".indexOf(suffixed[2]!.toUpperCase()) + 1;
			return String(BigInt(suffixed[1]!) * (/i$/i.test(text) ? 1024n : 1000n) ** BigInt(power));
		}
		const number = Number(text);
		if (text === "" || Number.isNaN(number)) throw new DbError("CANNOT_PARSE_TEXT", `Cannot parse uint64 from string '${text}'`);
		return text;
	}
	if (info.type === "Char" && text.length > 1) {
		throw new DbError("SIZE_OF_FIXED_STRING_DOESNT_MATCH", "A setting's value string has to be an exactly one character long.");
	}
	if (info.type === "Int64" && !/^[+-]?\d+(\.\d+)?$/.test(text))
		throw new DbError("CANNOT_PARSE_TEXT", `Cannot parse int64 from string '${text}'`);
	if (info.type === "Float" && Number.isNaN(Number(text)))
		throw new DbError("CANNOT_PARSE_NUMBER", `Cannot parse float from string '${text}'`);
	return text;
}

/** How many threads the machine runs at once: the meaning of `max_threads = auto`. */
export function threadCount(): number {
	const { navigator } = globalThis as { navigator?: { hardwareConcurrency?: number } };
	return navigator?.hardwareConcurrency ?? 1;
}

/** Values of settings: those that were changed, on top of the defaults. */
export class Settings {
	readonly #changed: Map<string, string>;

	constructor(changed?: Iterable<readonly [string, string]>) {
		this.#changed = new Map(changed);
	}

	/** Sets a value from its text. */
	set(name: string, value: string): void {
		const info = known.get(name);
		if (!info) {
			if (/^(custom_|SQL_)/.test(name)) {
				this.#changed.set(name, value);
				return;
			}
			throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
		}
		this.#changed.set(info.name, normalize(info, value));
	}

	/** Goes back to the default. */
	reset(name: string): void {
		if (!known.has(name) && !this.#changed.has(name)) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
		this.#changed.delete(known.get(name)?.name ?? name);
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

	/** Names and values that were set. */
	changes(): ReadonlyMap<string, string> {
		return this.#changed;
	}

	clone(): Settings {
		return new Settings(this.#changed);
	}
}
