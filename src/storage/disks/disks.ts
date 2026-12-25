import { bytesToString, decodeUtf8, encodeUtf8, stringToBytes } from "../../common/bstr.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { expandMacros } from "../../common/macros.ts";
import type { Host } from "../../connectors/host.ts";
import type { CreateDiskQuery, CreateStoragePolicyQuery, FunctionCall } from "../../parser/ast.ts";
import { backQuote, backQuoteIfNeeded, formatNode, parseStatement, quoteString } from "../../parser/index.ts";
import type { ConfigNode } from "../../server/config/node.ts";
import { escapeFileName } from "../file-name.ts";
import type { Files } from "../files.ts";
import { fullPath } from "../full-path.ts";
import type { WebAccess } from "../http.ts";
import type { NamedCollections } from "../named-collections.ts";
import { ownDiskName, PlaceConfig, readDiskCall } from "./config.ts";
import type { Disk } from "./disk.ts";
import { FolderFiles } from "./folder-files.ts";
import { defaultDisk } from "./local.ts";
import { DEFAULT, StoragePolicy, Volume } from "./policy.ts";
import { makePolicy, readPolicy } from "./policy-config.ts";
import { type DiskPlace, makeDisk, statementTypes } from "./types.ts";
import "./encrypted.ts";
import type { FileCache } from "./objects/cache.ts";
import { ObjectDisk } from "./objects/register.ts";

/** What the disks of an engine may use. */
export interface DiskAccess {
	/** The section `storage_configuration` of the configuration of the server. */
	readonly configuration?: ConfigNode | undefined;
	/** The folder of the machine that local disks have to be in which statements make. */
	readonly customFolder?: string | undefined;
	/** The policy of new streams that name none. */
	readonly streamPolicy?: string | undefined;
	/** Opens a folder anywhere on the machine. Without it, a local disk is a folder beside the data. */
	open?(path: string): Files;
}

export interface DisksOptions extends DiskAccess {
	/** The data folder. */
	readonly files: Files;
	readonly collections: NamedCollections;
	readonly web?: WebAccess | undefined;
	readonly host?: Host | undefined;
	/** Name of this machine. */
	readonly hostName: string;
	readonly macros: ReadonlyMap<string, string>;
	/** Names of the tables that use a policy. */
	usersOf(policy: string): readonly string[];
	log(level: "error" | "warning" | "information", message: string): void;
}

/** A disk or a policy that was made with a statement. */
interface Stored<Query> {
	readonly query: Query;
	readonly path: string;
}

const diskFolder = "storage/disks";
const policyFolder = "storage/policies";
/** Starts the names of policies that are made for a single disk. */
const singleDisk = "__";

const isWord = (name: string): boolean => /^\w*$/.test(name);

const diskStatement = ({ name, definition }: CreateDiskQuery): string => `CREATE DISK ${backQuoteIfNeeded(name)} ${formatNode(definition)}`;

function encodeNode(node: ConfigNode): ConfigNode {
	const attributes = new Map([...node.attributes].map(([name, value]) => [name, encodeUtf8(value)]));
	return { name: encodeUtf8(node.name), text: encodeUtf8(node.text), attributes, children: node.children.map(encodeNode) };
}

/** Sorted by name. */
const sorted = <Item extends { readonly name: string }>(items: ReadonlyMap<string, Item>): Item[] =>
	[...items.values()].sort((a, b) => (a.name < b.name ? -1 : 1));

/** Runs something and says that a disk or a policy could not be made if it fails. */
async function making<Result>(what: "disk" | "storage policy", name: string, make: () => Result | Promise<Result>): Promise<Result> {
	try {
		return await make();
	} catch (error) {
		const { code, message } = toDbError(error);
		const kind = what === "disk" ? "CANNOT_CREATE_DISK" : "CANNOT_CREATE_STORAGE_POLICY";
		throw new DbError(kind, `Failed to create ${what} ${name}: error_code=${code} error_message=${message}`);
	}
}

/** The disks where tables can keep their data, and the policies that say which table uses which of them. */
export class Disks {
	readonly #options: DisksOptions;
	readonly #disks = new Map<string, Disk>();
	readonly #policies = new Map<string, StoragePolicy>();
	readonly #storedDisks = new Map<string, Stored<CreateDiskQuery>>();
	readonly #storedPolicies = new Map<string, Stored<CreateStoragePolicyQuery>>();

	constructor(options: DisksOptions) {
		this.#options = options;
		const section = this.#section("disks").find(([name]) => name === DEFAULT);
		this.#disks.set(DEFAULT, defaultDisk(options.files, section?.[1]));
		this.#addDefaultPolicy();
	}

	#addDefaultPolicy(): void {
		const volume = new Volume({ name: DEFAULT, disks: [this.default] });
		this.#policies.set(DEFAULT, new StoragePolicy(DEFAULT, [volume]));
	}

	#section(name: "disks" | "policies"): readonly (readonly [name: string, config: PlaceConfig])[] {
		const node = this.#options.configuration?.children.find((child) => child.name === name);
		return node ? new PlaceConfig(encodeNode(node)).sections : [];
	}

	/** Makes the disks and policies of the configuration, and those that were made with statements. */
	async load(): Promise<void> {
		const { log } = this.#options;
		for (const [name, config] of this.#section("disks")) {
			if (name === DEFAULT) continue;
			if (!isWord(name)) throw this.#wrongName(name);
			this.#disks.set(name, await makeDisk(name, config, this.#place));
		}
		let waiting = this.#read(diskFolder, "create_disk");
		// A disk can be made of another one, so each round makes those whose other disk is there.
		while (waiting.length > 0) {
			const later: typeof waiting = [];
			for (const stored of waiting) {
				const { name, definition } = stored.query;
				this.#storedDisks.set(name, stored);
				try {
					const config = readDiskCall(definition, this.#options.collections);
					const inner = config.string("disk");
					if (inner !== "" && !this.#disks.has(inner) && waiting.some(({ query }) => query.name === inner)) later.push(stored);
					else this.#addCustom(await makeDisk(name, config, this.#place));
				} catch (error) {
					log("error", `Failed to load disk ${name}: ${toDbError(error).display()}`);
				}
			}
			if (later.length === waiting.length) break;
			waiting = later;
		}
		for (const [name, config] of this.#section("policies")) {
			if (!isWord(name))
				throw new DbError("EXCESSIVE_ELEMENT_IN_CONFIG", `Storage policy name can contain only alphanumeric and '_' (${backQuote(name)})`);
			this.#policies.set(name, makePolicy(name, config, this.#disks));
		}
		for (const stored of this.#read(policyFolder, "create_storage_policy")) {
			const { name, config } = stored.query;
			this.#storedPolicies.set(name, stored);
			try {
				this.#policies.set(name, makePolicy(name, readPolicy(name, config, this.#disks), this.#disks));
			} catch (error) {
				log("error", `Failed to load storage policy ${name}: ${toDbError(error).display()}`);
			}
		}
	}

	#read<Kind extends "create_disk" | "create_storage_policy">(folder: string, kind: Kind) {
		const { files } = this.#options;
		const found: Stored<Extract<CreateDiskQuery | CreateStoragePolicyQuery, { kind: Kind }>>[] = [];
		for (const file of files.list(folder)) {
			if (!file.endsWith(".sql")) continue;
			const path = `${folder}/${file}`;
			const query = parseStatement(bytesToString(files.read(path)));
			if (query.kind === kind) found.push({ query: query as (typeof found)[number]["query"], path });
		}
		return found;
	}

	#write<Query extends CreateDiskQuery | CreateStoragePolicyQuery>(folder: string, query: Query, text: string): Stored<Query> {
		const path = `${folder}/${escapeFileName(query.name)}.sql`;
		this.#options.files.write(path, stringToBytes(`${text}\n`), { sync: true });
		return { query, path };
	}

	#wrongName(name: string): DbError {
		return new DbError("EXCESSIVE_ELEMENT_IN_CONFIG", `Disk name can contain only alphanumeric and '_' (${name})`);
	}

	get #place(): DiskPlace {
		const { files, web, host, hostName, log, macros } = this.#options;
		const openAny = this.#options.open;
		const open = openAny
			? (path: string) => openAny(decodeUtf8(path))
			: (path: string) => new FolderFiles(files, `storage/local${path.replace(/\/$/, "")}`);
		const openCache = (path: string): Files => {
			if (path.startsWith("/")) return open(path);
			if (path.split("/").includes("..")) throw new DbError("BAD_ARGUMENTS", `The cache path ${path} is outside of the data folder`);
			return new FolderFiles(files, `caches/${path.replace(/\/$/, "")}`);
		};
		return { files, disks: this.#disks, web, host, hostName, log, open, openCache, expand: (text) => expandMacros(text, macros) };
	}

	/** The policy of new streams that name none. */
	get streamPolicy(): string {
		return this.#options.streamPolicy ?? "";
	}

	get default(): Disk {
		return this.#disks.get(DEFAULT)!;
	}

	/** All disks, sorted by name. */
	get all(): readonly Disk[] {
		return sorted(this.#disks);
	}

	/** All policies, sorted by name. */
	get policies(): readonly StoragePolicy[] {
		return sorted(this.#policies);
	}

	/** Those that keep copies of what is far away. */
	get caches(): readonly FileCache[] {
		return this.all.flatMap((disk) => (disk instanceof ObjectDisk && disk.fileCache ? disk.fileCache : []));
	}

	find(name: string): Disk | undefined {
		return this.#disks.get(name);
	}

	get(name: string): Disk {
		const disk = this.#disks.get(name);
		if (!disk) throw new DbError("UNKNOWN_DISK", `Unknown disk ${name}`);
		return disk;
	}

	policy(name: string): StoragePolicy {
		const policy = this.#policies.get(name);
		if (!policy) throw new DbError("UNKNOWN_POLICY", `Unknown storage policy ${backQuote(name)}`);
		return policy;
	}

	/** Another folder of the machine, or one beside the data if disks cannot have others. */
	openFolder(path: string): Files {
		return this.#place.openCache(path);
	}

	/** The disk whose files these are. Parts in memory belong to the default disk. */
	diskOf(files: Files): Disk {
		return this.all.find((disk) => disk.files === files) ?? this.default;
	}

	/** The policy of tables that name just a disk. */
	policyOfDisk(name: string): StoragePolicy {
		const policyName = `${singleDisk}${name}`;
		let policy = this.#policies.get(policyName);
		if (!policy) {
			const volume = new Volume({ name: `_volume_${name}`, disks: [this.get(name)], type: "SINGLE_DISK" });
			policy = new StoragePolicy(policyName, [volume], 0);
			this.#policies.set(policyName, policy);
		}
		return policy;
	}

	/** Names of the policies with a disk. */
	policiesOf(disk: Disk): string[] {
		return this.policies.filter(({ disks }) => disks.includes(disk)).map(({ name }) => name);
	}

	/** The disk of `SETTINGS disk = disk(…)`, whose name comes from its definition. */
	async ownDisk(definition: FunctionCall): Promise<Disk> {
		const name = ownDiskName(definition);
		const known = this.#disks.get(name);
		if (known) return known;
		const disk = await this.#makeCustom(name, readDiskCall(definition, this.#options.collections), this.#disks);
		this.#addCustom(disk);
		return disk;
	}

	async #makeCustom(name: string, config: PlaceConfig, disks: ReadonlyMap<string, Disk>): Promise<Disk> {
		// Nothing may be written outside of the folder, so this comes before the disk is made.
		if (config.string("type", "local") === "local") this.#checkCustomFolder(config.string("path"));
		const disk = await makeDisk(name, config, { ...this.#place, disks });
		if (!disk.kind.remote) this.#checkCustomFolder(disk.path);
		return disk;
	}

	#addCustom(disk: Disk): void {
		disk.isCustom = true;
		this.#disks.set(disk.name, disk);
	}

	/** Throws if a local disk of a statement is somewhere else on the machine than it may be. */
	#checkCustomFolder(path: string): void {
		const { customFolder, open } = this.#options;
		if (!open || path === "") return;
		if (!customFolder) {
			const setting = "custom_local_disks_base_directory";
			throw new DbError("BAD_ARGUMENTS", `Base path for custom local disks must be defined in config file by \`${setting}\``);
		}
		if (isInside(path, encodeUtf8(customFolder))) return;
		const folder = encodeUtf8(customFolder);
		throw new DbError("BAD_ARGUMENTS", `Path of the custom local disk must be inside \`${folder}\` directory`);
	}

	/** The statement that makes a disk again. */
	statementOf(disk: Disk): string | undefined {
		const stored = this.#storedDisks.get(disk.name);
		if (stored) return diskStatement(stored.query);
		return disk.name === DEFAULT
			? `CREATE DISK ${backQuote(DEFAULT)}(type = local, path = ${quoteString(fullPath(this.#options.files, ""))})`
			: undefined;
	}

	async createDisk(query: CreateDiskQuery): Promise<void> {
		const { name, definition, orReplace, ifNotExists } = query;
		if (this.#disks.has(name)) {
			if (ifNotExists) return;
			if (!orReplace) throw new DbError("DISK_ALREADY_EXISTS", `DISK '${name}' already exists`);
		}
		const config = readDiskCall(definition, this.#options.collections);
		if (!isWord(name)) throw this.#wrongName(name);
		const type = config.string("type");
		if (type === "") throw new DbError("BAD_ARGUMENTS", "Missing 'type' when create disk");
		if (!statementTypes.has(type)) throw new DbError("BAD_ARGUMENTS", `Disk type '${type}' is not supported.`);
		const old = this.#disks.get(name);
		const others = new Map(this.#disks);
		others.delete(name);
		const disk = await making("disk", name, () => this.#makeCustom(name, config, others));
		this.#storedDisks.set(name, this.#write(diskFolder, query, diskStatement(query)));
		// Tables go on with the disk that they have, until the next start.
		if (!old || this.policiesOf(old).length === 0) this.#addCustom(disk);
	}

	dropDisk(name: string, ifExists: boolean): void {
		const fail = (reason: string): DbError => new DbError("CANNOT_DELETE_DISK", reason);
		if (name === DEFAULT) throw fail(`Cannot drop '${name}' disk`);
		const disk = this.#disks.get(name);
		if (!disk) {
			if (ifExists) return;
			throw new DbError("UNKNOWN_DISK", `Cannot drop \`${name}\` disk, it does not exist`);
		}
		const users = this.policiesOf(disk);
		if (users.length > 0) throw fail(`Cannot drop disk '${name}', it used by: ${users.join(", ")}`);
		this.#disks.delete(name);
		disk.close();
		const stored = this.#storedDisks.get(name);
		if (stored) this.#options.files.remove(stored.path);
		this.#storedDisks.delete(name);
	}

	async createPolicy(query: CreateStoragePolicyQuery): Promise<void> {
		const { name, config: text, orReplace, ifNotExists } = query;
		const config = readPolicy(name, text, this.#disks);
		if (this.#policies.has(name)) {
			if (ifNotExists) return;
			if (!orReplace) throw new DbError("STORAGE_POLICY_ALREADY_EXISTS", `Storage policy '${name}' already exists`);
		}
		const policy = await making("storage policy", name, () => makePolicy(name, config, this.#disks));
		if (name === DEFAULT) return;
		this.#storedPolicies.set(name, this.#write(policyFolder, query, `CREATE STORAGE POLICY ${backQuoteIfNeeded(name)} AS $$${text}$$`));
		// Tables go on with the policy that they have, until the next start.
		if (this.#options.usersOf(name).length === 0) this.#policies.set(name, policy);
	}

	/** Nothing happens if there is no such policy. */
	dropPolicy(name: string): void {
		const fail = (reason: string): DbError => new DbError("CANNOT_DELETE_STORAGE_POLICY", reason);
		if (name === DEFAULT) throw fail(`Cannot drop '${name}' storage policy`);
		if (!this.#policies.has(name)) return;
		const users = this.#options.usersOf(name);
		if (users.length > 0) throw fail(`Cannot drop storage policy '${name}', it used by: ${users.join(", ")}`);
		this.#policies.delete(name);
		const stored = this.#storedPolicies.get(name);
		if (stored) this.#options.files.remove(stored.path);
		this.#storedPolicies.delete(name);
	}

	/** Waits until all that was written is safe. */
	async settle(): Promise<void> {
		for (const disk of this.#disks.values()) {
			await disk.files.settle?.("").catch((error) => this.#options.log("error", `Disk ${disk.name}: ${toDbError(error).display()}`));
		}
	}

	close(): void {
		for (const disk of this.#disks.values()) if (disk.name !== DEFAULT) disk.close();
	}
}

/** Whether a folder is another one or somewhere in it. */
function isInside(path: string, folder: string): boolean {
	const steps = (text: string): string[] => {
		const result: string[] = [];
		for (const step of text.split("/")) {
			if (step === "..") result.pop();
			else if (step !== "" && step !== ".") result.push(step);
		}
		return result;
	};
	const inner = steps(path);
	return steps(folder).every((step, i) => inner[i] === step);
}
