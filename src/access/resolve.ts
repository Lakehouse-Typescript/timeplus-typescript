import { DbError } from "../common/errors.ts";
import type { RolesOrUsers, SettingsProfileElement } from "../parser/ast.ts";
import { type EntitySet, isIn, type SettingsElement } from "./entities.ts";
import { castElement, checkSettingName, isIgnored, type SettingOptions } from "./setting-limits.ts";
import type { AccessStorages } from "./storage.ts";

/** Finds what the names in a statement stand for. */

type Who = "users" | "roles" | "both";

function idOf(name: string, who: Who, storages: AccessStorages): string {
	const user = who === "both" ? storages.find("user", name) : undefined;
	return user ?? storages.idOf(who === "users" ? "user" : "role", name);
}

/** The set that a statement names. `currentUser` is the id of the user who runs it. */
export function resolveSet(set: RolesOrUsers, storages: AccessStorages, who: Who = "both", currentUser = ""): EntitySet {
	const { all = false, names, exceptNames } = set;
	const ids = all ? [] : names.map((name) => idOf(name, who, storages));
	if (set.currentUser && !all) ids.push(currentUser);
	const exceptIds = new Set(exceptNames.map((name) => idOf(name, who, storages)));
	if (set.exceptCurrentUser) exceptIds.add(currentUser);
	return { all, ids: new Set(ids.filter((id) => !exceptIds.has(id))), exceptIds };
}

/** The users and roles of a set. */
export function membersOf(set: EntitySet, storages: AccessStorages): string[] {
	if (!set.all) return [...set.ids];
	const ids = [...storages.entities("user"), ...storages.entities("role")].map(([id]) => id);
	return ids.filter((id) => isIn(set, id));
}

export function resolveSettings(
	elements: readonly SettingsProfileElement[],
	storages: AccessStorages,
	options: SettingOptions,
): SettingsElement[] {
	return elements.map((element) => {
		const { setting, writability } = element;
		if (setting !== undefined) {
			if (!isIgnored(setting)) checkSettingName(setting, options);
			if (writability === "changeable_in_readonly" && !options.replacesLimits) {
				const reason = "is not allowed unless settings_constraints_replace_previous is enabled";
				throw new DbError("NOT_IMPLEMENTED", `CHANGEABLE_IN_READONLY for ${setting} ${reason}`);
			}
		}
		return castElement(element, (name) => storages.idOf("settings_profile", name));
	});
}
