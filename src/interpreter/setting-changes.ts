import { DbError } from "../common/errors.ts";
import { mapText } from "../common/setting-values.ts";
import type { Settings } from "../common/settings.ts";
import type { LiteralValue, SettingChange } from "../parser/ast.ts";
import { formatLiteral } from "../parser/index.ts";
import type { AccessControl, QueryContext } from "./context.ts";

/** The text of a value for a setting. */
export function settingText(value: LiteralValue): string {
	switch (value.type) {
		case "string":
			return value.value;
		case "bool":
			return value.value ? "1" : "0";
		case "null":
			throw new DbError("BAD_GET", "Bad get: has null, requested String");
		default:
			return formatLiteral(value);
	}
}

/** Gives a setting the value that a query has for it. */
export function changeSetting(settings: Settings, name: string, value: LiteralValue): void {
	switch (value.type) {
		case "null":
			settings.setConstant(name, { type: "null", value: undefined });
			break;
		case "bool":
		case "uint64":
		case "int64":
		case "float64":
			settings.setConstant(name, value);
			break;
		case "map":
			settings.set(name, mapText(value.value.map(([key, item]) => [settingText(key), settingText(item)])));
			break;
		default:
			settings.set(name, settingText(value));
	}
}

/** Carries out `a = 1, b = DEFAULT`, if the user may do that. */
export function changeSettings(settings: Settings, changes: readonly SettingChange[], access?: AccessControl): void {
	if (access?.checkSetting)
		for (const { name, value, isDefault } of changes)
			if (!isDefault && value.type !== "null") access.checkSetting(settings, name, settingText(value));
	for (const { name, value, isDefault } of changes) {
		if (isDefault) settings.reset(name);
		else changeSetting(settings, name, value);
	}
}

/** Carries out `SETTINGS a = 1, b = DEFAULT` for the rest of a query. */
export function applySettings(changes: readonly SettingChange[] | undefined, context: QueryContext): void {
	if (changes) changeSettings(context.settings, changes, context.internal ? undefined : context.engine.access);
}
