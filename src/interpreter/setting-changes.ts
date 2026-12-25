import { DbError } from "../common/errors.ts";
import type { LiteralValue, SettingChange } from "../parser/ast.ts";
import { formatLiteral } from "../parser/index.ts";
import type { QueryContext } from "./context.ts";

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

/** Carries out `SETTINGS a = 1, b = DEFAULT` for the rest of a query. */
export function applySettings(changes: readonly SettingChange[] | undefined, context: QueryContext): void {
	for (const { name, value, isDefault } of changes ?? []) {
		if (isDefault) context.settings.reset(name);
		else context.settings.set(name, settingText(value));
	}
}
