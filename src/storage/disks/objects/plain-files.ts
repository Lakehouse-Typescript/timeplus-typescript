import { bytesToString, stringToBytes } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import type { Files, OpenFile } from "../../files.ts";
import { Objects } from "./contents.ts";
import { type ListedObject, type ObjectStorage, randomLetters, type StoredObject } from "./storage.ts";

/** Files whose names are in the keys of the objects, so that nothing about them is kept on this machine. */

interface PlainFile {
	size: number;
	modified: number;
}

interface PlainFolder {
	/** What the keys of its files start with, without the slash. */
	key: string;
	/** Another object says which folder this is, since its key is not its path. */
	isMapped: boolean;
	readonly files: Map<string, PlainFile>;
	readonly folders: Set<string>;
}

/** The object that says which folder others belong to. */
const FOLDER_NAME = "prefix.path";

const join = (folder: string, name: string): string => (folder === "" ? name : `${folder}/${name}`);
const clean = (path: string): string => path.replace(/\/{2,}/g, "/").replace(/^\/|\/$/g, "");

function split(path: string): readonly [folder: string, name: string] {
	const at = path.lastIndexOf("/");
	return at < 0 ? ["", path] : [path.slice(0, at), path.slice(at + 1)];
}

export interface PlainFilesOptions {
	readonly root: string;
	readonly objects: Objects;
	/** Folders can be moved, because they have keys of their own: Proton's `plain_rewritable` metadata. */
	readonly movable?: boolean;
	readonly readOnly?: boolean;
}

/** Knows which files there are from a list of the objects: Proton's `plain` metadata. */
export class PlainFiles implements Files {
	readonly root: string;
	readonly #objects: Objects;
	readonly #movable: boolean;
	readonly #readOnly: boolean;
	readonly #folders: Map<string, PlainFolder>;

	/** `known` are the folders of the same files if they are read in another way. */
	constructor({ root, objects, movable = false, readOnly = false }: PlainFilesOptions, known?: PlainFiles) {
		this.root = root;
		this.#objects = objects;
		this.#movable = movable;
		this.#readOnly = readOnly;
		this.#folders = known ? known.#folders : new Map();
		if (!known) this.#addFolder("", objects.storage.prefix.replace(/\/$/, ""), false);
	}

	get storage(): ObjectStorage {
		return this.#objects.storage;
	}

	/** The same files, but read and written with other objects. */
	with(objects: Objects): PlainFiles {
		return new PlainFiles({ root: this.root, objects, movable: this.#movable, readOnly: this.#readOnly }, this);
	}

	#checkWritable(): void {
		if (this.#readOnly) throw new DbError("NOT_IMPLEMENTED", "Only read-only operations are supported");
	}

	#addFolder(path: string, key: string, isMapped: boolean): PlainFolder {
		const folder: PlainFolder = { key, isMapped, files: new Map(), folders: new Set() };
		this.#folders.set(path, folder);
		if (path === "") return folder;
		const [parent, name] = split(path);
		(this.#folders.get(parent) ?? this.#addFolder(parent, this.#keyOf(parent), false)).folders.add(name);
		return folder;
	}

	/** The key of a folder comes from the nearest one above that is known. */
	#keyOf(path: string): string {
		let above = path;
		let rest = "";
		while (!this.#folders.has(above)) {
			const [parent, name] = split(above);
			rest = `/${name}${rest}`;
			above = parent;
		}
		return `${this.#folders.get(above)!.key}${rest}`.replace(/^\//, "");
	}

	/** Reads which folders there are. Without folders that can be moved, that is not needed before {@link prepare}. */
	async load(): Promise<void> {
		if (this.#movable) await this.#take(await this.#objects.storage.list(this.#objects.storage.prefix), true);
	}

	async #take(found: readonly ListedObject[], readsNames: boolean): Promise<void> {
		const { storage } = this.#objects;
		const paths = new Map<string, string>();
		if (readsNames) {
			const names = found.filter(({ key }) => key.endsWith(`/${FOLDER_NAME}`));
			const objects = names.map(({ key, size }): StoredObject => ({ key, size }));
			await this.#objects.keep(objects);
			for (const object of objects) {
				const path = clean(bytesToString(this.#objects.read(FOLDER_NAME, [object])));
				const key = split(object.key)[0];
				if (!this.#folders.get(path)?.isMapped) paths.set(key, path);
			}
			for (const [key, path] of [...paths].sort(([, a], [, b]) => (a < b ? -1 : 1))) this.#addFolder(path, key, true);
		}
		const folderOf = (key: string): string => {
			const known = paths.get(key);
			if (known !== undefined) return known;
			if (key === "" || key.length < storage.prefix.length) return "";
			const [parent, name] = split(key);
			return join(folderOf(parent), name);
		};
		for (const { key, size, modified } of found) {
			const [folderKey, name] = split(key);
			if (name === "" || name === FOLDER_NAME) continue;
			const path = folderOf(folderKey);
			(this.#folders.get(path) ?? this.#addFolder(path, folderKey, false)).files.set(name, { size, modified });
		}
	}

	#find(path: string): { readonly folder: PlainFolder; readonly name: string; readonly file: PlainFile } | undefined {
		const [parent, name] = split(clean(path));
		const folder = this.#folders.get(parent);
		const file = folder?.files.get(name);
		return file && { folder: folder!, name, file };
	}

	#file(path: string): StoredObject & PlainFile {
		const found = this.#find(path);
		if (!found) throw new DbError("FILE_DOESNT_EXIST", `File ${path} doesn't exist`);
		return { key: join(found.folder.key, found.name), ...found.file };
	}

	objectsOf(path: string): readonly StoredObject[] {
		return [this.#file(path)];
	}

	/** All files in a folder and in those inside. */
	filesIn(folder: string): string[] {
		return this.#foldersIn(clean(folder))
			.reverse()
			.flatMap((path) => Array.from(this.#folders.get(path)!.files.keys(), (name) => join(path, name)));
	}

	exists(path: string): boolean {
		return this.isFolder(path) || this.#find(path) !== undefined;
	}

	isFolder(path: string): boolean {
		return this.#folders.has(clean(path));
	}

	size(path: string): number {
		return this.#file(path).size;
	}

	modified(path: string): number {
		if (!this.isFolder(path)) return this.#file(path).modified;
		return Math.max(0, ...Array.from(this.#folders.get(clean(path))!.files.values(), ({ modified }) => modified));
	}

	read(path: string): Uint8Array {
		return this.#objects.read(path, [this.#file(path)]);
	}

	/** Makes room for a new file and gives its key. */
	#add(path: string, size: number): string {
		this.#checkWritable();
		const [parent, name] = split(clean(path));
		const folder = this.#folders.get(parent) ?? this.#addFolder(parent, this.#keyOf(parent), false);
		folder.files.set(name, { size, modified: Date.now() });
		return join(folder.key, name);
	}

	write(path: string, bytes: Uint8Array): void {
		this.#objects.write(path, this.#add(path, bytes.length), bytes);
	}

	open(path: string, mode: "read" | "write"): OpenFile {
		if (mode === "read") return this.#objects.open(path, [this.#file(path)]);
		if ((this.#find(path)?.file.size ?? 0) > 0) throw new DbError("NOT_IMPLEMENTED", "Files on this disk cannot be added to");
		const object = this.#objects.create(path, this.#add(path, 0));
		const { file } = this.#find(path)!;
		const never = (): never => {
			throw new DbError("NOT_IMPLEMENTED", "Files on this disk can only be written from front to back");
		};
		let isOpen = true;
		return {
			path,
			size: () => file.size,
			read: never,
			append: (bytes) => {
				object.append(bytes);
				file.size += bytes.length;
			},
			write: never,
			truncate: never,
			sync: () => {},
			close: () => {
				if (isOpen) object.finish();
				isOpen = false;
			},
		};
	}

	list(path: string): string[] {
		const folder = this.#folders.get(clean(path));
		return folder ? [...folder.folders, ...folder.files.keys()].sort() : [];
	}

	makeFolder(path: string): void {
		const folder = clean(path);
		if (!this.#movable || folder === "" || this.#folders.get(folder)?.isMapped) return;
		const known = this.#folders.get(folder);
		if (known) known.isMapped = true;
		else this.#addFolder(folder, this.#newKey(folder), true);
		this.#nameFolder(folder);
	}

	/** Folders in one that is known get random keys, since they may be moved. */
	#newKey(path: string): string {
		let above = split(path)[0];
		while (above !== "" && !this.#folders.get(above)?.isMapped) above = split(above)[0];
		if (above === "") return this.#keyOf(path);
		const between = split(path.slice(above.length + 1))[0];
		return `${this.#folders.get(above)!.key}/${join(between, randomLetters(16))}`;
	}

	#nameFolder(path: string): void {
		this.#objects.write(path, `${this.#folders.get(path)!.key}/${FOLDER_NAME}`, stringToBytes(`${path}/`));
	}

	/** A folder and those in it, those that are the deepest first. */
	#foldersIn(path: string): string[] {
		const folder = this.#folders.get(path);
		if (!folder) return [];
		return [...Array.from(folder.folders, (name) => this.#foldersIn(join(path, name))).flat(), path];
	}

	rename(from: string, to: string): void {
		const [source, target] = [clean(from), clean(to)];
		if (!this.#folders.has(source)) {
			this.link(source, target);
			this.remove(source);
			return;
		}
		if (this.#folders.has(target)) throw new DbError("FILE_ALREADY_EXISTS", `The new (destination) path '${target}/' already exists`);
		for (const path of this.#foldersIn(source)) {
			const folder = this.#folders.get(path)!;
			if (!folder.isMapped) throw new DbError("NOT_IMPLEMENTED", `Folder ${path} cannot be moved on this disk`);
		}
		for (const path of this.#foldersIn(source).reverse()) {
			const folder = this.#folders.get(path)!;
			const moved = target + path.slice(source.length);
			this.#folders.delete(path);
			const [parent, name] = split(moved);
			(this.#folders.get(parent) ?? this.#addFolder(parent, this.#keyOf(parent), false)).folders.add(name);
			this.#folders.set(moved, folder);
			this.#nameFolder(moved);
		}
		const [parent, name] = split(source);
		this.#folders.get(parent)!.folders.delete(name);
	}

	/** Makes a copy, since an object has just one name. */
	link(from: string, to: string): void {
		const { key, size } = this.#file(from);
		this.#objects.copy(to, key, this.#add(to, size));
	}

	remove(path: string): void {
		if (!this.exists(path)) return;
		this.#checkWritable();
		const name = clean(path);
		const [parent, last] = split(name);
		if (!this.#folders.has(name)) {
			const found = this.#find(name);
			if (!found) return;
			found.folder.files.delete(last);
			this.#objects.remove([join(found.folder.key, last)]);
			return;
		}
		const keys: string[] = [];
		for (const inner of this.#foldersIn(name)) {
			const { key, files, isMapped } = this.#folders.get(inner)!;
			for (const file of files.keys()) keys.push(join(key, file));
			if (isMapped) keys.push(`${key}/${FOLDER_NAME}`);
			if (inner !== "") this.#folders.delete(inner);
			else files.clear();
		}
		this.#folders.get(parent)?.folders.delete(last);
		this.#objects.remove(keys);
	}

	free(): number {
		return Number.POSITIVE_INFINITY;
	}

	capacity(): number {
		return Number.POSITIVE_INFINITY;
	}

	/** Others may have written to the folder, so it is listed again unless its folders have keys of their own. */
	async prepare(path: string, all = false): Promise<void> {
		const folder = clean(path);
		if (!this.#movable) await this.#take(await this.#objects.storage.list(join(this.#keyOf(folder), "")), false);
		const wanted = this.filesIn(folder).filter((file) => all || Objects.isSmall(file));
		await this.#objects.keep(wanted.map((file) => this.#file(file)));
	}

	settle(path: string): Promise<void> {
		return this.#objects.settle(clean(path));
	}

	room(): Promise<void> {
		return this.#objects.room();
	}
}
