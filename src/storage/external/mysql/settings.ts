import { settingText } from "../../../interpreter/setting-changes.ts";
import type { SettingChange } from "../../../parser/ast.ts";
import type { NamedCollection } from "../../named-collections.ts";
import { EngineSettings } from "../../storage-settings.ts";
import type { MySqlPoolOptions } from "./pool.ts";

/** Settings of what reaches MySQL, from `SETTINGS` or a named collection. Times are in seconds. */

const defaults = {
	connection_pool_size: 16,
	connection_max_tries: 3,
	connection_wait_timeout: 5,
	connection_auto_close: 1,
	connect_timeout: 10,
	read_write_timeout: 300,
};

/** Which types become more than text. */
export const typeSupport = "mysql_datatypes_support_level";

export const mySqlSettings: readonly string[] = [...Object.keys(defaults), typeSupport];

/** What a named collection says about them. */
export const settingsIn = (collection: NamedCollection): SettingChange[] =>
	mySqlSettings.flatMap((name) => {
		const value = collection.get(name);
		return value === undefined ? [] : [{ name, value: { type: "string", value } }];
	});

/** The last value for a name wins. `other` has values that count instead of the usual ones. */
export function poolOptions(given: readonly SettingChange[], other: Partial<typeof defaults> = {}): MySqlPoolOptions {
	const changes = given.filter(({ name }) => name !== typeSupport);
	const settings = new EngineSettings({ ...defaults, ...other }, "MySQL", changes);
	return {
		size: settings.get("connection_pool_size"),
		tries: settings.get("connection_max_tries"),
		patience: settings.get("connection_wait_timeout") * 1000,
		connectTimeout: settings.get("connect_timeout") * 1000,
		timeout: settings.get("read_write_timeout") * 1000,
	};
}

/** The value of {@link typeSupport}, if there is one. */
export function typeSupportIn(given: readonly SettingChange[]): string | undefined {
	const found = given.findLast(({ name }) => name === typeSupport);
	return found && settingText(found.value);
}
