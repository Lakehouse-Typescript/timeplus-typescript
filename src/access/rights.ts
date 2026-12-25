import { accessNames, accessRights, accessFlags as flagsByName, grantable } from "../parser/access-types.ts";
import { backQuoteIfNeeded } from "../parser/quoting.ts";

/** The rights of a user or role: a tree of databases, tables and columns with bits of `access-types.ts`. */

/** Rights in one place; what is absent stands for every database, table or column. */
export interface RightsElement {
	readonly flags: bigint;
	readonly database?: string | undefined;
	readonly table?: string | undefined;
	readonly columns?: readonly string[] | undefined;
	readonly grantOption?: boolean | undefined;
	/** The rights are taken away from what is granted one level higher. */
	readonly isRevoke?: boolean | undefined;
}

/** The bits of rights that are known to exist. */
export function rightFlags(...names: string[]): bigint {
	let flags = 0n;
	for (const name of names) {
		const known = flagsByName(name);
		if (known === undefined) throw new Error(`There is no right ${name}`);
		flags |= known;
	}
	return flags;
}

const levels = [grantable.global, grantable.database, grantable.table, grantable.column] as const;

class RightsNode {
	readonly level: number;
	/** What is inherited, without partial revokes and with grants of its own. */
	flags: bigint;
	/** What is granted on this node and on everything below it. */
	min = 0n;
	/** What is granted on this node or anywhere below it. */
	max = 0n;
	children: Map<string, RightsNode> | undefined;

	constructor(level = 0, flags = 0n) {
		this.level = level;
		this.flags = flags;
	}

	copy(): RightsNode {
		const node = new RightsNode(this.level, this.flags);
		node.min = this.min;
		node.max = this.max;
		if (this.children) node.children = new Map(Array.from(this.children, ([name, child]) => [name, child.copy()]));
		return node;
	}

	get isEmpty(): boolean {
		return this.flags === 0n && !this.children;
	}

	/** Grants or revokes on `path`, and there on each of `columns`. */
	change(change: "grant" | "revoke", flags: bigint, path: readonly string[], columns?: readonly string[]): void {
		if (path.length === 0 && !columns) {
			if (change === "grant") this.#add(flags & levels[this.level]!);
			else this.#remove(flags);
			this.#tidy();
			return;
		}
		for (const name of path.length > 0 ? [path[0]!] : columns!) {
			const child = this.#childFor(name);
			if (path.length > 0) child.change(change, flags, path.slice(1), columns);
			else child.change(change, flags, []);
			if (this.#isAsParent(child)) this.#drop(name);
		}
		this.#updateRange();
	}

	has(flags: bigint, path: readonly string[], columns?: readonly string[], depth = 0): boolean {
		const missing = flags & ~this.min;
		if (missing === 0n) return true;
		if (depth === path.length && !columns) return false;
		if ((missing & ~this.max) !== 0n) return false;
		const names = depth < path.length ? [path[depth]!] : columns!;
		return names.every((name) => {
			const child = this.children?.get(name);
			if (!child) return (missing & ~this.flags) === 0n;
			return depth < path.length ? child.has(missing, path, columns, depth + 1) : (missing & ~child.flags) === 0n;
		});
	}

	unite(other: RightsNode): void {
		this.#unite(other);
		this.#tidy();
	}

	intersect(other: RightsNode): void {
		this.#intersect(other);
		this.#tidy();
	}

	/** Changes the bits of each node, children first. */
	modify(change: (node: RightsNode) => bigint): void {
		this.#modify(change);
		this.#tidy();
	}

	#childFor(name: string): RightsNode {
		let child = this.children?.get(name);
		if (!child) {
			child = new RightsNode(this.level + 1, this.flags & levels[this.level + 1]!);
			this.children ??= new Map();
			this.children.set(name, child);
		}
		return child;
	}

	#drop(name: string): void {
		this.children!.delete(name);
		if (this.children!.size === 0) this.children = undefined;
	}

	/** Whether a child says nothing that its parent does not say already. */
	#isAsParent(child: RightsNode): boolean {
		return (this.flags & levels[child.level]!) === child.flags && !child.children;
	}

	#add(flags: bigint): void {
		this.flags |= flags & levels[this.level]!;
		for (const child of this.children?.values() ?? []) child.#add(flags);
	}

	#remove(flags: bigint): void {
		this.flags &= ~flags;
		for (const child of this.children?.values() ?? []) child.#remove(flags);
	}

	#unite(other: RightsNode): void {
		for (const [name, child] of other.children ?? []) this.#childFor(name).#unite(child);
		this.flags |= other.flags;
		for (const [name, child] of this.children ?? []) if (!other.children?.has(name)) child.#add(other.flags);
	}

	#intersect(other: RightsNode): void {
		for (const [name, child] of other.children ?? []) this.#childFor(name).#intersect(child);
		this.flags &= other.flags;
		for (const [name, child] of this.children ?? []) if (!other.children?.has(name)) child.#remove(~other.flags);
	}

	#modify(change: (node: RightsNode) => bigint): void {
		for (const child of this.children?.values() ?? []) child.#modify(change);
		this.#updateRange();
		this.flags = change(this) & levels[this.level]!;
		this.#updateRange();
	}

	#tidy(): void {
		for (const [name, child] of this.children ?? []) {
			child.#tidy();
			if (this.#isAsParent(child)) this.#drop(name);
		}
		this.#updateRange();
	}

	#updateRange(): void {
		this.min = this.max = this.flags;
		if (!this.children) return;
		let min = levels[0];
		for (const child of this.children.values()) {
			min &= child.min;
			this.max |= child.max;
		}
		// Rights that children cannot have do not depend on them.
		this.min &= min | (levels[this.level]! & ~levels[this.level + 1]!);
	}
}

/** One entry of the list from which `GRANT` statements are written. */
interface Entry {
	readonly flags: bigint;
	readonly path: readonly string[];
	readonly grantOption: boolean;
	readonly isRevoke: boolean;
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function compareEntries(a: Entry, b: Entry): number {
	for (let i = 0; i < Math.min(a.path.length, b.path.length); i++) {
		const order = compareText(a.path[i]!, b.path[i]!);
		if (order !== 0) return order;
	}
	return a.path.length - b.path.length || Number(a.isRevoke) - Number(b.isRevoke) || Number(a.grantOption) - Number(b.grantOption);
}

/** The differences between each node and its parent, for all rights and for those with grant option. */
function collectEntries(
	entries: Entry[],
	path: readonly string[],
	node: RightsNode | undefined,
	inherited: bigint,
	nodeWithOption: RightsNode | undefined,
	inheritedWithOption: bigint,
): void {
	const level = levels[path.length]!;
	const before = inherited & level;
	const beforeWithOption = inheritedWithOption & level;
	const flags = node ? node.flags : before;
	const flagsWithOption = nodeWithOption ? nodeWithOption.flags : beforeWithOption;
	const revoked = before & ~flags;
	const granted = flagsWithOption & ~beforeWithOption;
	const add = (flags: bigint, isRevoke: boolean, grantOption: boolean) => {
		if (flags !== 0n) entries.push({ flags, path, isRevoke, grantOption });
	};
	add(revoked, true, false);
	add(beforeWithOption & ~flagsWithOption & ~revoked, true, true);
	add(flags & ~before & ~granted, false, false);
	add(granted, false, true);
	for (const name of new Set([...(node?.children?.keys() ?? []), ...(nodeWithOption?.children?.keys() ?? [])])) {
		const child = node?.children?.get(name);
		collectEntries(entries, [...path, name], child, flags, nodeWithOption?.children?.get(name), flagsWithOption);
	}
}

/** Entries for columns of one table become elements such as `SELECT(a, b)`. */
function joinColumns(entries: readonly Entry[]): RightsElement[] {
	const [first] = entries;
	const { grantOption, isRevoke } = first!;
	const [database, table] = first!.path;
	const elements: RightsElement[] = [];
	let handled = 0n;
	let start = 0;
	let end = entries.length;
	const left = (entry: Entry) => entry.flags & ~handled;
	for (;;) {
		while (start < end && left(entries[start]!) === 0n) start++;
		while (start < end && left(entries[end - 1]!) === 0n) end--;
		if (start >= end) return elements;
		const rest = entries.slice(start, end);
		let flags = left(rest[0]!);
		for (const entry of rest) flags = left(entry) & flags || flags;
		const columns = rest.filter((entry) => (left(entry) & flags) === flags).map(({ path }) => path[2]!);
		elements.push({ flags, database, table, columns, grantOption, isRevoke });
		handled |= flags;
	}
}

function toElements(entries: Entry[]): RightsElement[] {
	entries.sort(compareEntries);
	const elements: RightsElement[] = [];
	for (let i = 0; i < entries.length; ) {
		const { flags, path, grantOption, isRevoke } = entries[i]!;
		const [database, table] = path;
		if (path.length < 3) {
			elements.push({ flags, database, table, grantOption, isRevoke });
			i++;
			continue;
		}
		let end = i + 1;
		const isSame = (entry: Entry) =>
			entry.path.length === 3 &&
			entry.path[0] === database &&
			entry.path[1] === table &&
			entry.grantOption === grantOption &&
			entry.isRevoke === isRevoke;
		while (end < entries.length && isSame(entries[end]!)) end++;
		elements.push(...joinColumns(entries.slice(i, end)));
		i = end;
	}
	return elements;
}

const pathOf = ({ database, table }: RightsElement): string[] =>
	database === undefined ? [] : table === undefined ? [database] : [database, table];

export class AccessRights {
	#all: RightsNode | undefined;
	#withOption: RightsNode | undefined;

	static from(elements: Iterable<RightsElement>): AccessRights {
		const rights = new AccessRights();
		for (const element of elements) rights.apply(element);
		return rights;
	}

	copy(): AccessRights {
		const rights = new AccessRights();
		rights.#all = this.#all?.copy();
		rights.#withOption = this.#withOption?.copy();
		return rights;
	}

	grant(element: RightsElement): void {
		this.#all = changed(this.#all ?? new RightsNode(), "grant", element);
		if (element.grantOption) this.#withOption = changed(this.#withOption ?? new RightsNode(), "grant", element);
	}

	/** With `grantOption` only the option is taken away. */
	revoke(element: RightsElement): void {
		if (this.#withOption) this.#withOption = changed(this.#withOption, "revoke", element);
		if (this.#all && !element.grantOption) this.#all = changed(this.#all, "revoke", element);
	}

	/** Grants, or takes away what is a partial revoke. */
	apply(element: RightsElement): void {
		if (element.isRevoke) this.revoke(element);
		else this.grant(element);
	}

	has(element: RightsElement): boolean {
		const root = element.grantOption ? this.#withOption : this.#all;
		return root ? root.has(element.flags, pathOf(element), element.columns) : element.flags === 0n;
	}

	/** Adds all rights of `other`. */
	unite(other: AccessRights): void {
		const unite = (root: RightsNode | undefined, more: RightsNode | undefined) => {
			if (!root || !more) return root ?? more?.copy();
			root.unite(more);
			return root;
		};
		this.#all = unite(this.#all, other.#all);
		this.#withOption = unite(this.#withOption, other.#withOption);
	}

	/** Leaves only what `other` has too. */
	intersect(other: AccessRights): void {
		const intersect = (root: RightsNode | undefined, more: RightsNode | undefined) => {
			if (!root || !more) return undefined;
			root.intersect(more);
			return root.isEmpty ? undefined : root;
		};
		this.#all = intersect(this.#all, other.#all);
		this.#withOption = intersect(this.#withOption, other.#withOption);
	}

	/** What `GRANT` and `REVOKE` statements would have to say to get these rights. */
	elements(): RightsElement[] {
		if (!this.#all) return [];
		const entries: Entry[] = [];
		collectEntries(entries, [], this.#all, 0n, this.#withOption, 0n);
		return toElements(entries);
	}

	/** These rights together with those that follow from them. */
	withImplied(): AccessRights {
		const rights = this.copy();
		rights.#all?.modify(impliedBy);
		for (const database of ["system", "information_schema", "INFORMATION_SCHEMA"]) rights.grant({ flags: SELECT, database });
		return rights;
	}
}

function changed(root: RightsNode, change: "grant" | "revoke", element: RightsElement): RightsNode | undefined {
	root.change(change, element.flags, pathOf(element), element.columns);
	return root.isEmpty ? undefined : root;
}

const SELECT = rightFlags("SELECT");
const SHOW_COLUMNS = rightFlags("SHOW COLUMNS");
const SHOW_TABLES = rightFlags("SHOW TABLES");
const SHOW_DICTIONARIES = rightFlags("SHOW DICTIONARIES");
const SHOW_DATABASES = rightFlags("SHOW DATABASES");
const CREATE_TABLE = rightFlags("CREATE TABLE");
const CREATE_TEMPORARY_TABLE = rightFlags("CREATE TEMPORARY TABLE");
const RELOAD_DICTIONARY = rightFlags("SYSTEM RELOAD DICTIONARY");
const RELOAD_EMBEDDED_DICTIONARIES = rightFlags("SYSTEM RELOAD EMBEDDED DICTIONARIES");
const dictionaryFlags = rightFlags(...accessRights.filter(([, target]) => target === "dictionary").map(([name]) => name));
const tableFlags = grantable.table & ~grantable.column & ~dictionaryFlags;
const databaseFlags = grantable.database & ~grantable.table;

/** Who has a right on the left also has the one on the right. */
const implications = [
	["CREATE TABLE", "CREATE VIEW"],
	["DROP TABLE", "DROP VIEW"],
	["ALTER TABLE", "ALTER VIEW"],
	["ALTER TTL", "ALTER MATERIALIZE TTL"],
].map(([right, implied]) => [rightFlags(right!), rightFlags(implied!)] as const);

function impliedBy({ level, flags: given, min, max }: RightsNode): bigint {
	let flags = given;
	for (const [right, implied] of implications) if (flags & right) flags |= implied;
	if (level === 0) {
		if (max & CREATE_TABLE) flags |= CREATE_TEMPORARY_TABLE;
		if (min & RELOAD_DICTIONARY) flags |= RELOAD_EMBEDDED_DICTIONARIES;
	}
	// Whoever may do something with an object may also see it, and the table and database where it is.
	if (flags & grantable.column) flags |= SHOW_COLUMNS;
	if (flags & tableFlags || (level <= 2 && flags & SHOW_COLUMNS) || (level === 2 && max & SHOW_COLUMNS)) flags |= SHOW_TABLES;
	if (flags & dictionaryFlags) flags |= SHOW_DICTIONARIES;
	const showsObjects = SHOW_TABLES | SHOW_DICTIONARIES;
	if (flags & databaseFlags || (level <= 1 && flags & showsObjects) || (level === 1 && max & showsObjects)) flags |= SHOW_DATABASES;
	return flags;
}

// Texts

const isSamePlace = (a: RightsElement, b: RightsElement) => a.database === b.database && a.table === b.table;
const hasSameOptions = (a: RightsElement, b: RightsElement) => !a.grantOption === !b.grantOption && !a.isRevoke === !b.isRevoke;

/** Whether two elements are written in one `GRANT` statement, one behind the other. */
export const belongTogether = (a: RightsElement, b: RightsElement): boolean => isSamePlace(a, b) && hasSameOptions(a, b);

/** `SELECT(a, b), INSERT ON database.table` */
export function rightsText({ flags, database, table, columns }: RightsElement): string {
	const names = columns?.length === 0 ? [] : accessNames(flags);
	const columnText = columns ? `(${columns.map(backQuoteIfNeeded).join(", ")})` : "";
	const place = database === undefined ? "*.*" : `${backQuoteIfNeeded(database)}.${table === undefined ? "*" : backQuoteIfNeeded(table)}`;
	return `${names.map((name) => name + columnText).join(", ") || "USAGE"} ON ${place}`;
}
