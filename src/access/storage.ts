import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { randomUuid } from "../common/uuid.ts";
import type { GrantQuery, RolesOrUsers, SettingsProfileElement, Statement } from "../parser/ast.ts";
import { backQuote, formatNode, parseStatements } from "../parser/index.ts";
import { completeFiles } from "../storage/complete-files.ts";
import type { Files } from "../storage/files.ts";
import {
	changeProfile,
	changeQuota,
	changeRole,
	changeRowPolicy,
	changeUser,
	createStatement,
	grantStatements,
	type ResolvedParts,
} from "./definitions.ts";
import {
	type Entity,
	type EntityOf,
	type EntitySet,
	type EntityType,
	entityWords,
	grantRole,
	nameWithType,
	newProfile,
	newQuota,
	newRole,
	newRowPolicy,
	newUser,
	type Role,
	type SettingsElement,
	type User,
} from "./entities.ts";
import { castElement } from "./setting-limits.ts";

/** Where users, roles and the like are kept. */

/** Entities by id and by name, in the order in which they came. */
export class AccessStorage {
	readonly name: string;
	readonly kind: string;
	/** What `system.user_directories` tells about it. */
	readonly parameters: Readonly<Record<string, string>>;
	readonly #entities = new Map<string, Entity>();
	readonly #idsByName = new Map<string, string>();

	constructor(name: string, kind: string, parameters: Readonly<Record<string, string>> = {}) {
		this.name = name;
		this.kind = kind;
		this.parameters = parameters;
	}

	get entities(): ReadonlyMap<string, Entity> {
		return this.#entities;
	}

	find(type: EntityType, name: string): string | undefined {
		return this.#idsByName.get(`${type} ${name}`);
	}

	get(id: string): Entity | undefined {
		return this.#entities.get(id);
	}

	set(id: string, entity: Entity): void {
		const old = this.#entities.get(id);
		if (old) this.#idsByName.delete(`${old.type} ${old.name}`);
		this.#entities.set(id, entity);
		this.#idsByName.set(`${entity.type} ${entity.name}`, id);
	}

	delete(id: string): void {
		const old = this.#entities.get(id);
		if (!old) return;
		this.#idsByName.delete(`${old.type} ${old.name}`);
		this.#entities.delete(id);
	}
}

const folder = "access";
const itself = (id: string) => id;

const readSet = ({ all = false, names, exceptNames }: RolesOrUsers): EntitySet => ({
	all,
	ids: new Set(names),
	exceptIds: new Set(exceptNames),
});

const readSettings = (elements: readonly SettingsProfileElement[]): SettingsElement[] =>
	elements.map((element) => castElement(element, itself));

/** Gives a user or a role the rights that a `GRANT` in its file names. */
function readGrant<T extends User | Role>(entity: T, { kind, rights, grantOption, adminOption = false, roles }: GrantQuery): T {
	const granted = entity.rights.copy();
	for (const { flags, database, table, columns } of rights) {
		granted.apply({ flags, database, table, columns, grantOption, isRevoke: kind === "revoke" });
	}
	let own = entity.roles;
	for (const id of roles?.names ?? []) own = grantRole(own, id, adminOption);
	return { ...entity, rights: granted, roles: own };
}

/** Makes an entity from the statements of its file, in which ids stand in the place of names. */
export function readEntity(text: string): Entity {
	let entity: Entity | undefined;
	for (const { statement } of parseStatements(text)) {
		const parts: ResolvedParts = {
			...("settings" in statement && statement.settings && { settings: readSettings(statement.settings as SettingsProfileElement[]) }),
			...("roles" in statement && statement.roles && { to: readSet(statement.roles) }),
		};
		if (statement.kind === "create_user") {
			const { defaultRoles, grantees } = statement;
			const sets = { ...(defaultRoles && { defaultRoles: readSet(defaultRoles) }), ...(grantees && { grantees: readSet(grantees) }) };
			entity = changeUser(newUser(statement.names[0]!.name), statement, { ...parts, ...sets });
		} else if (statement.kind === "create_role") entity = changeRole(newRole(statement.names[0]!), statement, parts);
		else if (statement.kind === "create_settings_profile") entity = changeProfile(newProfile(statement.names[0]!), statement, parts);
		else if (statement.kind === "create_quota") entity = changeQuota(newQuota(statement.names[0]!), statement, parts);
		else if (statement.kind === "create_row_policy") {
			const { name, database = "", table } = statement.names[0]!;
			entity = changeRowPolicy(newRowPolicy({ name, database, table }), statement, parts);
		} else if ((statement.kind === "grant" || statement.kind === "revoke") && (entity?.type === "user" || entity?.type === "role")) {
			entity = readGrant(entity, statement);
		}
	}
	if (!entity) throw new DbError("INCORRECT_ACCESS_ENTITY_DEFINITION", "No access entities attached");
	return entity;
}

/** The statements from which {@link readEntity} makes the entity again. */
export function entityText(entity: Entity): string {
	const statements: Statement[] = [createStatement(entity, itself)];
	if (entity.type === "user" || entity.type === "role") statements.push(...grantStatements(entity, itself));
	return statements.map((statement) => `${formatNode(statement)};\n`).join("");
}

/** The storage that statements change. Each entity is a file, named after its id. */
export class MetaStorage extends AccessStorage {
	readonly #files: Files;

	constructor(files: Files) {
		super("metastore", "metastore");
		this.#files = files;
		for (const file of completeFiles(files, folder)) {
			const id = /^(.*)\.sql$/.exec(file)?.[1];
			if (id !== undefined) super.set(id, readEntity(bytesToString(files.read(`${folder}/${file}`))));
		}
	}

	override set(id: string, entity: Entity): void {
		this.#files.write(`${folder}/${id}.sql`, stringToBytes(entityText(entity)), { sync: true });
		super.set(id, entity);
	}

	override delete(id: string): void {
		this.#files.remove(`${folder}/${id}.sql`);
		super.delete(id);
	}
}

/** All storages as one. Entities of the first ones hide those of the same name in later ones; only the first can be changed. */
export class AccessStorages {
	readonly #meta: MetaStorage;
	readonly #all: AccessStorage[];
	#version = 0;

	constructor(files: Files, others: readonly AccessStorage[] = []) {
		this.#meta = new MetaStorage(files);
		this.#all = [this.#meta, ...others];
	}

	/** Grows with each change. */
	get version(): number {
		return this.#version;
	}

	get storages(): readonly AccessStorage[] {
		return this.#all;
	}

	/** Puts new storages in the place of all but the one that statements change. */
	setOthers(others: readonly AccessStorage[]): void {
		this.#all.splice(1, this.#all.length, ...others);
		this.#version++;
	}

	*entities<Type extends EntityType>(type: Type): Generator<readonly [id: string, entity: EntityOf<Type>, storage: AccessStorage]> {
		for (const storage of this.#all) {
			for (const [id, entity] of storage.entities) if (entity.type === type) yield [id, entity as EntityOf<Type>, storage];
		}
	}

	get(id: string): Entity | undefined {
		for (const storage of this.#all) {
			const entity = storage.get(id);
			if (entity) return entity;
		}
		return undefined;
	}

	storageOf(id: string): AccessStorage | undefined {
		return this.#all.find((storage) => storage.get(id) !== undefined);
	}

	/** The entity, if there is one of this type. */
	read<Type extends EntityType>(type: Type, id: string): EntityOf<Type> | undefined {
		const entity = this.get(id);
		return entity?.type === type ? (entity as EntityOf<Type>) : undefined;
	}

	readonly nameOf = (id: string): string | undefined => this.get(id)?.name;

	find(type: EntityType, name: string): string | undefined {
		for (const storage of this.#all) {
			const id = storage.find(type, name);
			if (id !== undefined) return id;
		}
		return undefined;
	}

	/** Like {@link find}, but throws if there is none. */
	idOf(type: EntityType, name: string): string {
		const id = this.find(type, name);
		if (id !== undefined) return id;
		const [word, missing] = entityWords[type];
		throw new DbError(missing, `There is no ${word} ${backQuote(name)} in user directories`);
	}

	/** Adds new entities. Those that are there already are an error, are replaced or are left alone. */
	insert(entities: readonly Entity[], ifExists: "fail" | "replace" | "keep"): string[] {
		return this.#each("inserting", entities, nameWithType, (entity) => {
			const old = this.#meta.find(entity.type, entity.name);
			if (old !== undefined && ifExists === "keep") return undefined;
			if (old !== undefined && ifExists === "fail") {
				const name = nameWithType(entity);
				throw new DbError("ACCESS_ENTITY_ALREADY_EXISTS", `${name}: cannot insert because ${name} already exists in metastore`);
			}
			if (old !== undefined) this.#meta.delete(old);
			const id = randomUuid();
			this.#meta.set(id, entity);
			return id;
		});
	}

	/** With `skips` those that statements cannot change are left alone. */
	update(ids: readonly string[], change: (entity: Entity) => Entity, skips = false): void {
		this.#each("updating", ids, this.#title, (id) => {
			if (skips && !this.#meta.get(id)) return undefined;
			const old = this.#own(id);
			const changed = change(old);
			if (changed.name !== old.name && this.#meta.find(old.type, changed.name) !== undefined) {
				const { type, name } = changed;
				throw new DbError(
					"ACCESS_ENTITY_ALREADY_EXISTS",
					`${nameWithType(old)}: cannot rename to ${backQuote(name)} because ${nameWithType({ type, name })} already exists in metastore`,
				);
			}
			if (entityText(changed) !== entityText(old)) this.#meta.set(id, changed);
			return id;
		});
	}

	remove(ids: readonly string[], skips = false): void {
		this.#each("removing", ids, this.#title, (id) => {
			if (skips && !this.#meta.get(id)) return undefined;
			this.#own(id);
			this.#meta.delete(id);
			return id;
		});
	}

	#own(id: string): Entity {
		const entity = this.#meta.get(id);
		if (!entity) throw new DbError("ACCESS_ENTITY_NOT_FOUND", `ID(${id}) not found in metastore`);
		return entity;
	}

	readonly #title = (id: string): string => {
		const entity = this.get(id);
		return entity ? backQuote(entity.name) : `ID(${id})`;
	};

	/** Does something with one after the other. If one of several fails, the error tells how far it got. */
	#each<T>(what: string, items: readonly T[], titleOf: (item: T) => string, work: (item: T) => string | undefined): string[] {
		const titles = items.map(titleOf);
		const done: string[] = [];
		const ids: string[] = [];
		try {
			items.forEach((item, i) => {
				const id = work(item);
				if (id === undefined) return;
				this.#version++;
				ids.push(id);
				done.push(titles[i]!);
			});
		} catch (error) {
			if (error instanceof DbError && items.length > 1 && done.length > 0) {
				throw error.addMessage(`After successfully ${what} ${done.length}/${items.length}: ${done.join(", ")}`);
			}
			throw error;
		}
		return ids;
	}
}
