import { DbError } from "../common/errors.ts";
import { settingText } from "../interpreter/setting-changes.ts";
import type { SettingChange } from "../parser/ast.ts";

/** The settings of a small engine: names with their defaults, which are all numbers or booleans. */
export class EngineSettings<Name extends string> {
	readonly #values: Record<Name, number>;

	constructor(defaults: Readonly<Record<Name, number>>, engine: string, changes: readonly SettingChange[] = []) {
		this.#values = { ...defaults };
		for (const { name, value } of changes) {
			if (!Object.hasOwn(defaults, name)) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}: for storage ${engine}`);
			const text = settingText(value).toLowerCase();
			this.#values[name as Name] = text === "true" ? 1 : text === "false" ? 0 : Number(text);
		}
	}

	get(name: Name): number {
		return this.#values[name];
	}
}
