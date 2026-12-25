import { ByteWriter } from "../common/bytes.ts";
import { writeDateTimeText } from "../common/date-text.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { TimeZone } from "../common/time-zone.ts";
import type { QueryOrigin } from "../functions/misc/server.ts";
import { type ClientInfo, type Engine, type QueryContext, Session } from "../interpreter/context.ts";
import type { Authentication, Expression, Statement } from "../parser/ast.ts";
import { backQuote, backQuoteIfNeeded } from "../parser/quoting.ts";
import type { Chunk } from "../processors/chunk.ts";
import type { Configuration } from "../server/config/node.ts";
import { type Files, MemoryFiles } from "../storage/files.ts";
import type { Table, TableId } from "../storage/table.ts";
import { isIn } from "./entities.ts";
import { isAllowed, isFromHere, type Network, noNetwork } from "./hosts.ts";
import { type Credentials, isRightPassword } from "./passwords.ts";
import { type QuotaResource, type QuotaUsage, QuotaUsages } from "./quotas.ts";
import type { RightsElement } from "./rights.ts";
import { grantedOf, SessionAccess } from "./session-access.ts";
import { ProfileRules, type SettingOptions, sumOf } from "./setting-limits.ts";
import { elementOf, type Need, needsOf, tableFunctionRights } from "./statement-rights.ts";
import { AccessStorages } from "./storage.ts";
import { localUser, onlyUser, type UsersConfigOptions, usersFromConfig } from "./users-config.ts";

/** Decides who may do what. */

export interface AccessOptions {
	/** Where users and the like are kept that statements make; in memory if it is left out. */
	readonly files?: Files;
	/** The configuration of a server. Without one there is a user `default` who may do everything. */
	readonly config?: Configuration;
	/** The configuration with `users`, `profiles` and `quotas`, if these are not in the first one. */
	readonly users?: Configuration;
	/** Name of the file with the users. */
	readonly usersPath?: string;
	readonly network?: Network;
	/** The time zone of the server, for messages. */
	readonly timeZone?: string;
}

/** Counts what one query does for the quota of its user. */
export class QueryQuota {
	readonly #usage: QuotaUsage;
	readonly #user: string;

	constructor(usage: QuotaUsage, user: string) {
		this.#usage = usage;
		this.#user = user;
	}

	/** Counts the query itself. Throws if there were too many queries or errors. */
	start(kind: Statement["kind"]): void {
		if (kind === "union") this.use("query_selects", 1);
		else if (kind === "insert") this.use("query_inserts", 1);
		this.use("queries", 1);
		this.check("errors");
	}

	use(resource: QuotaResource, amount: number): void {
		if (amount > 0) this.#usage.use(this.#user, resource, amount);
	}

	/** Counts rows that the query gives, and the seconds that it took to get them. */
	useResult({ rows, byteSize }: Chunk, seconds = 0): void {
		this.use("result_rows", rows);
		this.use("result_bytes", byteSize);
		this.use("execution_time", seconds);
	}

	check(resource: QuotaResource): void {
		this.#usage.check(this.#user, resource);
	}

	countError(): void {
		this.#usage.use(this.#user, "errors", 1, false);
	}
}

export class AccessControl {
	readonly storages: AccessStorages;
	readonly settingOptions: SettingOptions;
	readonly quotas: QuotaUsages;
	readonly allowsNoPassword: boolean;
	readonly allowsPlainPassword: boolean;
	readonly #othersReadRows: boolean;
	readonly #defaultProfile: string;
	readonly #network: Network;
	readonly #configOptions: UsersConfigOptions;
	readonly #sessions = new WeakMap<Session, SessionAccess>();

	constructor({ files = new MemoryFiles(), config, users, usersPath, network = noNetwork, timeZone = "UTC" }: AccessOptions = {}) {
		const improvement = (name: string) => config?.bool(`access_control_improvements.${name}`) ?? false;
		this.#network = network;
		this.#defaultProfile = config?.string("default_profile") || "default";
		this.#othersReadRows = improvement("users_without_row_policies_can_read_rows");
		const prefixes = config?.string("custom_settings_prefixes").split(",") ?? [];
		this.settingOptions = {
			customPrefixes: prefixes.map((prefix) => prefix.trim()).filter((prefix) => prefix !== ""),
			replacesLimits: improvement("settings_constraints_replace_previous"),
		};
		this.allowsNoPassword = config?.bool("allow_no_password", true) ?? true;
		this.allowsPlainPassword = config?.bool("allow_plaintext_password", true) ?? true;
		const { allowsNoPassword, allowsPlainPassword } = this;
		this.#configOptions = { ...this.settingOptions, allowsNoPassword, allowsPlainPassword, othersReadRows: this.#othersReadRows };
		if (config) {
			const local = localUser(config);
			const fromConfig = usersFromConfig(users ?? config, this.#configOptions, usersPath);
			this.storages = new AccessStorages(files, [fromConfig, ...(local ? [local] : [])]);
		} else this.storages = new AccessStorages(files, [onlyUser()]);
		this.quotas = new QuotaUsages(this.storages, (milliseconds) => {
			const output = new ByteWriter(19);
			writeDateTimeText(output, Math.floor(milliseconds / 1000), TimeZone.get(timeZone));
			return output.toString();
		});
	}

	/** Takes the users of a configuration that has changed in place of the ones before. All others stay. */
	reload(users: Configuration, usersPath?: string): void {
		const [, , ...others] = this.storages.storages;
		this.storages.setOthers([usersFromConfig(users, this.#configOptions, usersPath), ...others]);
	}

	// Who somebody is

	/** How a user logs in, or `undefined` if there is no such user. */
	authenticationOf(name: string): Authentication | undefined {
		const id = this.storages.find("user", name);
		return id === undefined ? undefined : this.storages.read("user", id)?.auth;
	}

	/** The name and the password with which code that runs in the server can ask it something. */
	get localUser(): { readonly name: string; readonly password: string } | undefined {
		const name = "local_api_user";
		const id = this.storages.find("user", name);
		if (id === undefined || this.storages.storageOf(id)?.name !== "local_api") return undefined;
		const method = this.authenticationOf(name);
		return method?.password === undefined ? undefined : { name, password: method.password };
	}

	/** Checks who a client is, and gives a session with the settings of the user. */
	async logIn(engine: Engine, name: string, credentials: Credentials, client: ClientInfo): Promise<Session> {
		const { address = "" } = client;
		const refuse = (reason: string): never => {
			engine.log("error", "AccessControl", `from: ${address}, user: ${name}: Authentication failed: ${reason}`);
			const message = `${name}: Authentication failed: password is incorrect or there is no user with such name`;
			throw new DbError("AUTHENTICATION_FAILED", message);
		};
		const id = this.storages.find("user", name);
		const user = id === undefined ? undefined : this.storages.read("user", id);
		if (!user) return refuse(`There is no user \`${name}\` in user directories`);
		if (this.storages.storageOf(id!)?.name === "local_api" && !isFromHere(address)) {
			throw new DbError("AUTHENTICATION_FAILED", `User '${name}' is restricted to localhost connections`);
		}
		if (!(await isAllowed(user.hosts, address, this.#network))) return refuse(`Connections from ${address} are not allowed`);
		if (!isRightPassword(user.auth, credentials)) return refuse("Invalid credentials");
		const session = new Session(engine, user.name, client);
		this.enter(session);
		return session;
	}

	/** What a profile sets, by default the one that all users have. */
	settingsOf(profile = this.#defaultProfile): readonly (readonly [name: string, value: string])[] {
		if (this.storages.find("settings_profile", this.#defaultProfile) === undefined) {
			throw new DbError("THERE_IS_NO_PROFILE", `Settings profile ${backQuote(this.#defaultProfile)} not found`);
		}
		try {
			const parent = this.storages.idOf("settings_profile", profile);
			return sumOf([{ parent }], [], (id) => this.storages.read("settings_profile", id)).changes;
		} catch (error) {
			throw toDbError(error).addMessage(`, while trying to set settings profile ${profile}`);
		}
	}

	/** Gives a session the settings, limits and database of its user. */
	enter(session: Session): void {
		const access = this.of(session);
		const { user, roles } = access;
		const parents = [this.storages.idOf("settings_profile", this.#defaultProfile)];
		for (const [id, { to }] of this.storages.entities("settings_profile")) {
			if (isIn(to, access.userId, roles.enabled)) parents.push(id);
		}
		const elements = [...parents.map((parent) => ({ parent })), ...roles.settings, ...user.settings];
		const own = user.settings.flatMap(({ parent }) => parent ?? []);
		const sum = sumOf(elements, own, (id) => this.storages.read("settings_profile", id));
		for (const [name, value] of sum.changes) session.settings.set(name, value);
		session.settings.rules = new ProfileRules(this.storages, this.settingOptions, sum);
		if (user.defaultDatabase !== "") session.currentDatabase = user.defaultDatabase;
	}

	/** What the user of a session may do. */
	of(session: Session): SessionAccess {
		let access = this.#sessions.get(session);
		if (!access) {
			const { engine, user } = session;
			const log = (message: string) => engine.log("error", "RowPolicyCache", message);
			access = new SessionAccess(this.storages.idOf("user", user), this.storages, this.#othersReadRows, log);
			this.#sessions.set(session, access);
		}
		return access;
	}

	/** Work of the engine itself needs no rights. */
	#isFree({ internal, session }: QueryContext): boolean {
		return internal || (session.client.interface === "background" && !this.#sessions.has(session));
	}

	// Rights

	#refusal({ session, settings }: QueryContext, element: RightsElement): DbError | undefined {
		return this.of(session).refusal(element, settings, session.client);
	}

	/** Throws unless the user has rights such as `SELECT, INSERT` in a place. */
	check(context: QueryContext, need: Need): void {
		this.checkElement(context, elementOf(need));
	}

	checkElement(context: QueryContext, element: RightsElement): void {
		const refusal = this.#isFree(context) ? undefined : this.#refusal(context, element);
		if (refusal) throw refusal;
	}

	has(context: QueryContext, element: RightsElement): boolean {
		return this.#isFree(context) || !this.#refusal(context, element);
	}

	may(context: QueryContext, need: Need): boolean {
		return this.has(context, elementOf(need));
	}

	/** Throws unless the user may pass on all of these roles. */
	checkAdminOption(context: QueryContext, roles: Iterable<string>): void {
		const refusal = this.adminRefusal(context, roles);
		if (refusal) throw refusal;
	}

	adminRefusal(context: QueryContext, roles: Iterable<string>): DbError | undefined {
		if (this.#isFree(context)) return undefined;
		return this.of(context.session).adminRefusal(roles, () => this.may(context, { rights: "ROLE ADMIN" }));
	}

	/** Throws unless the user may run the statement. Reading, inserting and calling functions is checked where it is done. */
	checkStatement(statement: Statement, context: QueryContext): void {
		if (this.#isFree(context)) return;
		for (const need of needsOf(statement, context)) this.check(context, need);
	}

	/** Throws unless the user may read the columns. If there are none, one readable column of the table is enough. */
	checkSelect(table: Table, columns: readonly string[], context: QueryContext): void {
		if (this.#isFree(context)) return;
		const { database, name } = table.id;
		const need = { rights: "SELECT", database, table: name };
		const all = Array.from(table.metadata.columns, (column) => column.name);
		if (columns.length > 0 || all.length === 0) {
			this.check(context, { ...need, ...(columns.length > 0 && { columns }) });
			return;
		}
		if (all.some((column) => this.may(context, { ...need, columns: [column] }))) return;
		const wanted = `SELECT for at least one column on ${backQuoteIfNeeded(database)}.${backQuoteIfNeeded(name)}`;
		const { user } = context.session;
		throw new DbError("ACCESS_DENIED", `${user}: Not enough privileges. To execute this query it's necessary to have grant ${wanted}`);
	}

	checkInsert({ id }: Table, columns: readonly string[], context: QueryContext): void {
		this.check(context, { rights: "INSERT", database: id.database, table: id.name, columns });
	}

	/** Throws unless the user may look values up in a dictionary. */
	checkDictionary({ database, name }: TableId, context: QueryContext): void {
		this.check(context, { rights: "dictGet", database: database || "<no_database>", table: name });
	}

	checkNamedCollection(name: string, context: QueryContext): void {
		this.check(context, { rights: "NAMED COLLECTION", database: name });
	}

	/** The check for a table function. It comes first for those that go to other places; others tell first if their arguments are wrong. */
	tableFunctionCheck(name: string, allowsReadonly: boolean, context: QueryContext): { comesFirst: boolean; run(): void } | undefined {
		const rights = tableFunctionRights(name, allowsReadonly);
		if (rights === "") return undefined;
		return { comesFirst: rights !== "CREATE TEMPORARY TABLE", run: () => this.check(context, { rights }) };
	}

	/** The condition of the row policies for the user. */
	rowFilter(id: TableId, context: QueryContext): Expression | undefined {
		return this.#isFree(context) ? undefined : this.of(context.session).filter(id);
	}

	// Quotas

	/** The counters for a query, if the user has a quota. */
	quotaOf(context: QueryContext): QueryQuota | undefined {
		if (this.#isFree(context)) return undefined;
		const usage = this.usageOf(context.session);
		return usage && new QueryQuota(usage, context.session.user);
	}

	usageOf(session: Session): QuotaUsage | undefined {
		const { quota: found } = this.of(session);
		if (!found) return undefined;
		const { address = "", forwardedFor = "", quotaKey: clientKey = "" } = session.client;
		const forwardedAddress = forwardedFor.split(",").at(-1)!.trim();
		return this.quotas.of(found.id, found.quota, { user: session.user, address, forwardedAddress, clientKey });
	}

	// What functions tell

	originOf(context: QueryContext): QueryOrigin | undefined {
		const { session, settings, origin } = context;
		// Work of the engine itself has no user, and so no roles.
		if (this.#isFree(context)) return origin;
		return new Origin(this.storages, this.of(session), settings, origin);
	}
}

/** Names of the roles and profiles of a query, worked out when somebody asks. */
class Origin implements QueryOrigin {
	readonly #storages: AccessStorages;
	readonly #access: SessionAccess;
	readonly #settings: Settings;
	readonly initialQueryId?: string;
	readonly connectionId?: number;
	readonly shardNumber?: number;
	readonly shardCount?: number;

	constructor(storages: AccessStorages, access: SessionAccess, settings: Settings, more: QueryOrigin = {}) {
		this.#storages = storages;
		this.#access = access;
		this.#settings = settings;
		const { initialQueryId, connectionId, shardNumber, shardCount } = more;
		Object.assign(this, { initialQueryId, connectionId, shardNumber, shardCount });
	}

	#names(ids: Iterable<string>): string[] {
		return [...ids].flatMap((id) => this.#storages.nameOf(id) ?? []);
	}

	get #rules(): ProfileRules | undefined {
		const { rules } = this.#settings;
		return rules instanceof ProfileRules ? rules : undefined;
	}

	get currentRoles(): string[] {
		return this.#names(this.#access.roles.current);
	}

	get enabledRoles(): string[] {
		return this.#names(this.#access.roles.enabled);
	}

	get defaultRoles(): string[] {
		const { user } = this.#access;
		return this.#names(grantedOf(user, user.defaultRoles));
	}

	get currentProfiles(): string[] {
		return this.#names(this.#rules?.current ?? []);
	}

	get enabledProfiles(): string[] {
		return this.#names(this.#rules?.enabled ?? []);
	}

	get defaultProfiles(): string[] {
		return this.#names(this.#access.user.settings.flatMap(({ parent }) => parent ?? []));
	}
}
