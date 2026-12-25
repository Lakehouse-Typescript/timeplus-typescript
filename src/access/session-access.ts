import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { ClientInfo } from "../interpreter/context.ts";
import type { Expression } from "../parser/ast.ts";
import { backQuote, backQuoteIfNeeded } from "../parser/quoting.ts";
import type { TableId } from "../storage/table.ts";
import { type EntitySet, isIn, nameWithType, type Quota, type SettingsElement, type User } from "./entities.ts";
import { AccessRights, type RightsElement, rightFlags, rightsText } from "./rights.ts";
import { filterOf, filtersFor } from "./row-policies.ts";
import type { AccessStorages } from "./storage.ts";

/** Roles that count for a user: those of the session, and all that these have been granted. */
export interface EnabledRoles {
	readonly current: ReadonlySet<string>;
	readonly enabled: ReadonlySet<string>;
	readonly withAdminOption: ReadonlySet<string>;
	/** The rights and settings of all of them. */
	readonly rights: AccessRights;
	readonly settings: readonly SettingsElement[];
}

/** Roles that a user has, out of a set such as that of the default roles. */
export const grantedOf = ({ roles }: User, set: EntitySet): string[] => [...roles.all].filter((id) => isIn(set, id));

function enabledRolesOf(roles: User["roles"], chosen: readonly string[], storages: AccessStorages): EnabledRoles {
	const enabled = new Set<string>();
	const withAdminOption = new Set<string>();
	const rights = new AccessRights();
	const settings: SettingsElement[] = [];
	const add = (id: string, hasAdminOption: boolean): void => {
		const role = storages.read("role", id);
		if (!role) return;
		if (hasAdminOption) withAdminOption.add(id);
		if (enabled.has(id)) return;
		enabled.add(id);
		rights.unite(role.rights);
		settings.push(...role.settings);
		for (const granted of role.roles.all) add(granted, role.roles.withAdminOption.has(granted));
	};
	for (const id of chosen) add(id, roles.withAdminOption.has(id));
	return { current: new Set(chosen.filter((id) => enabled.has(id))), enabled, withAdminOption, rights, settings };
}

const flagsOf = (...names: string[]) => rightFlags(...names);
const tableChanges = flagsOf(
	"CREATE DATABASE",
	"CREATE TABLE",
	"CREATE VIEW",
	"ALTER TABLE",
	"ALTER VIEW",
	"DROP DATABASE",
	"DROP TABLE",
	"DROP VIEW",
	"TRUNCATE",
	"CREATE DICTIONARY",
	"DROP DICTIONARY",
);
const writes =
	tableChanges | flagsOf("INSERT", "OPTIMIZE", "SYSTEM", "KILL QUERY") | (flagsOf("ACCESS MANAGEMENT") & ~flagsOf("SHOW ACCESS"));
const CREATE_TEMPORARY_TABLE = flagsOf("CREATE TEMPORARY TABLE");
const INTROSPECTION = flagsOf("INTROSPECTION");

/** Everything about a user that has to be worked out again after a change of any user, role or policy. */
interface State {
	readonly version: number;
	readonly user: User | undefined;
	readonly roles: EnabledRoles;
	/** Those of the user and of the roles, with what follows from them. */
	readonly rights: AccessRights;
	filters?: ReturnType<typeof filtersFor>;
	quota?: { readonly id: string; readonly quota: Quota } | undefined;
	hasQuota?: boolean;
}

/** What the user of a session may do. It follows all changes of the user and of the roles. */
export class SessionAccess {
	readonly userId: string;
	readonly #storages: AccessStorages;
	readonly #othersReadRows: boolean;
	readonly #log: (message: string) => void;
	/** The roles of `SET ROLE`; the default roles if there are none. */
	#chosen: readonly string[] | undefined;
	#state: State | undefined;
	#name = "";

	constructor(userId: string, storages: AccessStorages, othersReadRows: boolean, log: (message: string) => void) {
		this.userId = userId;
		this.#storages = storages;
		this.#othersReadRows = othersReadRows;
		this.#log = log;
	}

	get #now(): State {
		const { version } = this.#storages;
		if (this.#state?.version === version) return this.#state;
		const user = this.#storages.read("user", this.userId);
		if (user) this.#name = user.name;
		const chosen = !user ? [] : (this.#chosen?.filter((id) => user.roles.all.has(id)) ?? grantedOf(user, user.defaultRoles));
		const roles = enabledRolesOf(user?.roles ?? { all: new Set(), withAdminOption: new Set() }, chosen, this.#storages);
		const rights = user?.rights.copy() ?? new AccessRights();
		if (user) rights.unite(roles.rights);
		this.#state = { version, user, roles, rights: rights.withImplied() };
		return this.#state;
	}

	/** The user; throws if there is none any more. */
	get user(): User {
		const { user } = this.#now;
		if (user) return user;
		throw new DbError("UNKNOWN_USER", "User has been dropped");
	}

	get exists(): boolean {
		return this.#now.user !== undefined;
	}

	get roles(): EnabledRoles {
		return this.#now.roles;
	}

	get rights(): AccessRights {
		return this.#now.rights;
	}

	/** The roles of a set, for `SET ROLE`. Throws if one that is named has not been granted. */
	grantedAmong(set: EntitySet): string[] {
		const { user } = this;
		if (set.all) return grantedOf(user, set);
		if ([...set.ids].some((id) => !user.roles.all.has(id))) {
			throw new DbError("SET_NON_GRANTED_ROLE", "Role should be granted to set current");
		}
		return [...set.ids];
	}

	/** `SET ROLE`; without roles the default ones count. */
	setRoles(ids: readonly string[] | undefined): void {
		this.#chosen = ids;
		this.#state = undefined;
	}

	/** Why the user may not do something, or `undefined` if that is allowed. */
	refusal(element: RightsElement, settings: Settings, { interface: from, httpMethod }: ClientInfo): DbError | undefined {
		const { flags, grantOption, database } = element;
		if (flags === 0n) return undefined;
		const { user, rights } = this.#now;
		const refuse = (code: ConstructorParameters<typeof DbError>[0], text: string) => new DbError(code, `${this.#name}: ${text}`);
		if (!user) return refuse("UNKNOWN_USER", "User has been dropped");
		// Temporary tables are always one's own.
		if (database === "") return undefined;
		if (!rights.has(element)) {
			const wanted = rightsText(element) + (grantOption ? " WITH GRANT OPTION" : "");
			const isGranted = grantOption && rights.has({ ...element, grantOption: false });
			const more = isGranted ? "The required privileges have been granted, but without grant option. " : "";
			return refuse("ACCESS_DENIED", `Not enough privileges. ${more}To execute this query it's necessary to have grant ${wanted}`);
		}
		const readonly = settings.number("readonly");
		if (readonly > 0) {
			if (grantOption) return refuse("READONLY", "Cannot change grants in readonly mode.");
			if (flags & writes || (readonly === 1 && flags & CREATE_TEMPORARY_TABLE)) {
				const hint =
					from === "http" && httpMethod === "get"
						? ". For queries over HTTP, method GET implies readonly. You should use method POST for modifying queries"
						: "";
				return refuse("READONLY", `Cannot execute query in readonly mode${hint}`);
			}
		}
		if (grantOption) return undefined;
		if (flags & tableChanges && !settings.bool("allow_ddl")) {
			return new DbError("QUERY_IS_PROHIBITED", `Cannot execute query. DDL queries are prohibited for the user ${this.#name}`);
		}
		if (flags & INTROSPECTION && !settings.bool("allow_introspection_functions")) {
			const text = "Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0";
			return refuse("FUNCTION_NOT_ALLOWED", text);
		}
		return undefined;
	}

	/** The first of some roles that the user may not pass on, as an error. */
	adminRefusal(ids: Iterable<string>, managesRoles: () => boolean): DbError | undefined {
		const missing = [...ids];
		if (missing.length === 0) return undefined;
		if (!this.exists) return new DbError("UNKNOWN_USER", "User has been dropped");
		if (managesRoles()) return undefined;
		const { enabled, withAdminOption } = this.roles;
		const id = missing.find((id) => !withAdminOption.has(id));
		if (id === undefined) return undefined;
		const name = this.#storages.nameOf(id) ?? `ID {${id}}`;
		const more = enabled.has(id) ? `Role ${backQuote(name)} is granted, but without ADMIN option. ` : "";
		const wanted = `To execute this query it's necessary to have the role ${backQuoteIfNeeded(name)} granted with ADMIN option.`;
		return new DbError("ACCESS_DENIED", `Not enough privileges. ${more}${wanted}`);
	}

	/** Throws unless the user may give rights to all of these users and roles. */
	checkGrantees(ids: Iterable<string>): void {
		const { grantees } = this.user;
		if (grantees.all && grantees.exceptIds.size === 0) return;
		for (const id of ids) {
			const entity = this.#storages.get(id);
			if ((entity?.type === "user" || entity?.type === "role") && !isIn(grantees, id)) {
				throw new DbError("ACCESS_DENIED", `${nameWithType(entity)} is not allowed as grantee`);
			}
		}
	}

	/** The condition for the rows of a table that the user may see. */
	filter(id: TableId): Expression | undefined {
		const state = this.#now;
		state.filters ??= filtersFor(this.userId, state.roles.enabled, this.#storages, this.#othersReadRows, this.#log);
		return filterOf(state.filters, id);
	}

	/** The first quota that is for the user. */
	get quota(): { readonly id: string; readonly quota: Quota } | undefined {
		const state = this.#now;
		if (state.hasQuota) return state.quota;
		state.hasQuota = true;
		for (const [id, quota] of this.#storages.entities("quota")) {
			if (!isIn(quota.to, this.userId, state.roles.enabled)) continue;
			state.quota = { id, quota };
			break;
		}
		return state.quota;
	}
}
