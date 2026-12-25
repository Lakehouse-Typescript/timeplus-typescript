import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { LiteralValue, SettingChange } from "../parser/ast.ts";
import { formatLiteral } from "../parser/index.ts";
import type { AccessControl, QueryContext } from "./context.ts";

/** The value of a setting as it was written, in the form in which settings are kept. */
export function settingText(value: LiteralValue): string {
	switch (value.type) {
		case "string":
			return value.value;
		case "bool":
			return value.value ? "1" : "0";
		case "null":
			throw new DbError("CANNOT_CONVERT_TYPE", "Cannot convert NULL to the type of a setting");
		default:
			return formatLiteral(value);
	}
}

/** Carries out `a = 1, b = DEFAULT`, if the user may do that. */
export function changeSettings(settings: Settings, changes: readonly SettingChange[], access?: AccessControl): void {
	if (access?.checkSetting)
		for (const { name, value, isDefault } of changes) if (!isDefault) access.checkSetting(settings, name, settingText(value));
	for (const { name, value, isDefault } of changes) {
		if (isDefault) settings.reset(name);
		else if (value.type === "float64") settings.setFloat(name, value.value, settingText(value));
		else settings.set(name, settingText(value));
	}
}

/** Carries out `SETTINGS a = 1, b = DEFAULT` for the rest of a query. */
export function applySettings(changes: readonly SettingChange[] | undefined, context: QueryContext): void {
	if (changes) changeSettings(context.settings, changes, context.internal ? undefined : context.engine.access);
}
