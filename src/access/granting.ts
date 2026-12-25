import type { QueryContext } from "../interpreter/context.ts";
import { grantable } from "../parser/access-types.ts";
import type { GrantQuery } from "../parser/ast.ts";
import type { AccessControl } from "./access-control.ts";
import { type Entity, type EntitySet, everybody, grantRole, isIn, nobody, type Role, revokeRole, type User } from "./entities.ts";
import { membersOf, resolveSet } from "./resolve.ts";
import { AccessRights, type RightsElement, rightFlags } from "./rights.ts";

/** `GRANT` and `REVOKE`: who may give or take what, and what that changes. */

/** The rights that a statement names, without those that cannot be granted in their place. */
function elementsOf({ rights, grantOption }: GrantQuery, currentDatabase: string): RightsElement[] {
	return rights.flatMap(({ flags, anyDatabase, database, table, columns }): RightsElement[] => {
		// Columns without a table say nothing.
		const place = anyDatabase ? {} : { database: database ?? currentDatabase, ...(table !== undefined && { table, columns }) };
		const level = anyDatabase ? "global" : table === undefined ? "database" : columns ? "column" : "table";
		const possible = flags & grantable[level];
		return possible === 0n ? [] : [{ flags: possible, ...place, grantOption }];
	});
}

interface Changes {
	readonly grantees: readonly string[];
	readonly rightsToGrant: readonly RightsElement[];
	rightsToRevoke: readonly RightsElement[];
	readonly rolesToGrant: readonly string[];
	rolesToRevoke: EntitySet;
	readonly adminOption: boolean;
}

function changesOf(query: GrantQuery, control: AccessControl, context: QueryContext): Changes {
	const { storages } = control;
	const { kind, replace = false, adminOption = false } = query;
	const isRevoke = kind === "revoke";
	const grantees = membersOf(resolveSet(query.grantees, storages, "both", control.of(context.session).userId), storages);
	const elements = elementsOf(query, context.currentDatabase);
	const roles = query.roles ? resolveSet(query.roles, storages, "roles") : nobody;
	const allRoles = () => Array.from(storages.entities("role"), ([id]) => id).filter((id) => isIn(roles, id));
	return {
		grantees,
		rightsToGrant: isRevoke ? [] : elements,
		rightsToRevoke: isRevoke ? elements : replace && !query.roles ? [{ flags: rightFlags("ALL") }] : [],
		rolesToGrant: isRevoke ? [] : roles.all ? allRoles() : [...roles.ids],
		rolesToRevoke: isRevoke ? roles : replace && query.roles ? everybody : nobody,
		adminOption,
	};
}

/**
 * Throws unless the user may do that. Whoever takes away everything only needs the rights that the others really have, so what is to be
 * taken away can become less. Gives false if it was not checked whether the user may change the grantees.
 */
function check(changes: Changes, control: AccessControl, context: QueryContext): boolean {
	const { storages } = control;
	const access = control.of(context.session);
	const { grantees, rightsToGrant, rightsToRevoke, rolesToGrant, rolesToRevoke, adminOption } = changes;
	let isChecked = false;
	const grantedTo = (): (User | Role)[] => {
		if (!isChecked) access.checkGrantees(grantees);
		isChecked = true;
		return grantees.flatMap((id) => storages.read("user", id) ?? storages.read("role", id) ?? []);
	};
	const mayPassOn = (element: RightsElement) => control.checkElement(context, { ...element, grantOption: true });

	for (const element of rightsToGrant) mayPassOn(element);
	if (!rightsToRevoke.every((element) => control.has(context, { ...element, grantOption: true }))) {
		const granted = new AccessRights();
		for (const { rights } of grantedTo()) granted.unite(rights);
		const revoked = AccessRights.from(rightsToRevoke);
		revoked.intersect(granted);
		const onlyOption = rightsToRevoke[0]!.grantOption;
		changes.rightsToRevoke = revoked.elements().filter(({ isRevoke, grantOption }) => !isRevoke && (grantOption || !onlyOption));
		for (const element of changes.rightsToRevoke) mayPassOn(element);
	}

	control.checkAdminOption(context, rolesToGrant);
	if (rolesToRevoke.all || control.adminRefusal(context, rolesToRevoke.ids)) {
		const granted = new Set(grantedTo().flatMap(({ roles }) => [...(adminOption ? roles.withAdminOption : roles.all)]));
		const ids = rolesToRevoke.all
			? [...granted].filter((id) => !rolesToRevoke.exceptIds.has(id))
			: [...rolesToRevoke.ids].filter((id) => granted.has(id));
		changes.rolesToRevoke = { ...nobody, ids: new Set(ids) };
		control.checkAdminOption(context, ids);
	}
	return isChecked;
}

function apply<T extends User | Role>(entity: T, changes: Changes): T {
	const { rightsToGrant, rightsToRevoke, rolesToGrant, rolesToRevoke, adminOption } = changes;
	const rights = entity.rights.copy();
	for (const element of rightsToRevoke) rights.revoke(element);
	for (const element of rightsToGrant) rights.grant(element);
	let { roles } = entity;
	for (const id of [...(adminOption ? roles.withAdminOption : roles.all)]) {
		if (isIn(rolesToRevoke, id)) roles = revokeRole(roles, id, adminOption);
	}
	for (const id of rolesToGrant) roles = grantRole(roles, id, adminOption);
	return { ...entity, rights, roles };
}

/** Carries out a `GRANT` or a `REVOKE`. */
export function grant(query: GrantQuery, control: AccessControl, context: QueryContext): void {
	const changes = changesOf(query, control, context);
	if (!check(changes, control, context)) control.of(context.session).checkGrantees(changes.grantees);
	control.storages.update(changes.grantees, (entity: Entity) =>
		entity.type === "user" || entity.type === "role" ? apply(entity, changes) : entity,
	);
}
