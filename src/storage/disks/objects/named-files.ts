import { stringToBytes } from "../../../common/bstr.ts";
import { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { DbError } from "../../../common/errors.ts";
import { readEscaped } from "../../../serialization/read-text.ts";
import { writeEscaped } from "../../../serialization/write-text.ts";
import type { Files, OpenFile } from "../../files.ts";
import { fullPath } from "../../full-path.ts";
import { Objects } from "./contents.ts";
import type { Journal, JournalObject } from "./journal.ts";
import type { ObjectStorage, StoredObject } from "./storage.ts";

/** What a small file on this machine says about a file that consists of objects somewhere else. */
export interface ObjectNames {
	/** With their whole keys. */
	readonly objects: readonly StoredObject[];
	/** How many other names the same file has. */
	readonly links: number;
	readonly isReadOnly: boolean;
	readonly inline: string;
	/** The small file has the whole keys too, and not just what is different in each. */
	readonly hasWholeKeys: boolean;
}

/** Name of the file with the last number of the journal. */
const REVISION = "revision.txt";
const usualVersion = 4;
const wholeKeys = 5;

export function writeNames({ objects, links, isReadOnly, inline, hasWholeKeys }: ObjectNames, prefix: string): Uint8Array {
	const output = new ByteWriter();
	const total = objects.reduce((sum, { size }) => sum + size, 0);
	output.text(`${hasWholeKeys ? wholeKeys : usualVersion}\n${objects.length}\t${total}\n`);
	for (const { key, size } of objects) {
		output.text(`${size}\t`);
		writeEscaped(output, stringToBytes(hasWholeKeys ? key : key.slice(prefix.length)));
		output.text("\n");
	}
	output.text(`${links}\n${isReadOnly ? 1 : 0}\n`);
	writeEscaped(output, stringToBytes(inline));
	output.text("\n");
	return output.copy();
}

export function readNames(bytes: Uint8Array, prefix: string, path: string): ObjectNames {
	const input = new ByteReader(bytes);
	const next = (): string => {
		const text = readEscaped(input).toString();
		input.position++;
		return text;
	};
	const number = (): number => {
		const text = next();
		if (/^\d+$/.test(text)) return Number(text);
		throw new DbError("CORRUPTED_DATA", `Cannot read which objects belong to ${path}`);
	};
	const version = number();
	if (version < 1 || version > wholeKeys) {
		const message = `Unknown metadata file version. Path: ${path}. Version: ${version}. Maximum expected version: ${wholeKeys}`;
		throw new DbError("UNKNOWN_FORMAT", message);
	}
	const count = number();
	number();
	const objects = Array.from({ length: count }, (): StoredObject => {
		const size = number();
		const key = next();
		if (version === wholeKeys) return { size, key };
		if (version > 1) return { size, key: prefix + key };
		if (key.startsWith(prefix)) return { size, key };
		const message = `Path in metadata does not correspond to root path. Path: ${key}, root path: ${prefix}, disk path: ${path}`;
		throw new DbError("UNKNOWN_FORMAT", message);
	});
	const links = number();
	const isReadOnly = version >= 3 && number() !== 0;
	return { objects, links, isReadOnly, inline: version >= 4 ? next() : "", hasWholeKeys: version === wholeKeys };
}

const noObjects: ObjectNames = { objects: [], links: 0, isReadOnly: false, inline: "", hasWholeKeys: false };

interface NewObject {
	append(bytes: Uint8Array): void;
	finish(): void;
}

/** Writes a file. What was written is an object of its own each time that the file is synced or closed. */
class ObjectsWriter implements OpenFile {
	readonly path: string;
	readonly #start: () => NewObject;
	readonly #onClose: () => void;
	readonly #stored: () => number;
	#object: NewObject | undefined;
	#size = 0;

	/** `stored` tells how many bytes the file has without those that this one is just writing. */
	constructor(path: string, stored: () => number, start: () => NewObject, onClose: () => void) {
		this.path = path;
		this.#stored = stored;
		this.#start = start;
		this.#onClose = onClose;
	}

	size(): number {
		return this.#stored() + this.#size;
	}

	read(): never {
		throw new DbError("NOT_IMPLEMENTED", "A file on this disk that is being written cannot be read");
	}

	append(bytes: Uint8Array): void {
		if (bytes.length === 0) return;
		this.#object ??= this.#start();
		this.#object.append(bytes);
		this.#size += bytes.length;
	}

	write(offset: number, bytes: Uint8Array): void {
		if (offset !== this.size()) throw new DbError("NOT_IMPLEMENTED", "Files on this disk can only grow at their end");
		this.append(bytes);
	}

	truncate(size: number): void {
		if (size !== this.size()) throw new DbError("NOT_IMPLEMENTED", "Files on this disk cannot be cut");
	}

	sync(): void {
		this.#object?.finish();
		this.#object = undefined;
		this.#size = 0;
	}

	close(): void {
		this.sync();
		this.#onClose();
	}
}

/**
 * Files that consist of objects, each with a small file on this machine that says which: Proton's `local` metadata. Files can have several
 * names, and are moved without touching the objects.
 */
export class NamedFiles implements Files {
	readonly root: string | undefined;
	readonly #names: Files;
	readonly #objects: Objects;
	/** What is left out of keys in the small files. */
	readonly #prefix: string;
	readonly journal: Journal | undefined;

	constructor(names: Files, objects: Objects, prefix: string, journal?: Journal) {
		this.root = names.root;
		this.#names = names;
		this.#objects = objects;
		this.#prefix = prefix;
		this.journal = journal;
	}

	get storage(): ObjectStorage {
		return this.#objects.storage;
	}

	/** The same files, but read and written with other objects. */
	with(objects: Objects): NamedFiles {
		return new NamedFiles(this.#names, objects, this.#prefix, this.journal);
	}

	#newObject(path: string): Pick<JournalObject, "key"> & Partial<JournalObject> {
		const key = this.#objects.storage.newKey();
		return this.journal?.file(path, key) ?? { key };
	}

	/** Writes down in the storage what became of a file. */
	#note(path: string, entry: JournalObject | undefined): void {
		if (entry) this.#objects.note(path, entry.key, entry.attributes);
	}

	/** What the small file of a path says. */
	namesOf(path: string): ObjectNames {
		return readNames(this.#names.read(path), this.#prefix, fullPath(this, path));
	}

	objectsOf(path: string): readonly StoredObject[] {
		return this.namesOf(path).objects;
	}

	#putNames(path: string, names: ObjectNames): void {
		this.#names.write(path, writeNames(names, this.#prefix));
	}

	/** Changes the small file for all of its names. */
	#changeNames(path: string, names: ObjectNames): void {
		const file = this.#names.open(path, "write");
		try {
			file.truncate(0);
			file.append(writeNames(names, this.#prefix));
		} finally {
			file.close();
		}
	}

	exists(path: string): boolean {
		return this.#names.exists(path);
	}

	isFolder(path: string): boolean {
		return this.#names.isFolder(path);
	}

	size(path: string): number {
		return this.namesOf(path).objects.reduce((sum, { size }) => sum + size, 0);
	}

	modified(path: string): number {
		return this.#names.modified(path);
	}

	read(path: string): Uint8Array {
		return this.#objects.read(path, this.objectsOf(path));
	}

	write(path: string, bytes: Uint8Array): void {
		if (this.#names.exists(path)) this.#unlink(path);
		// Without an object, nobody would know of an empty file when the names are lost.
		if (bytes.length === 0 && !this.journal) {
			this.#putNames(path, noObjects);
			return;
		}
		const { key, attributes } = this.#newObject(path);
		this.#objects.write(path, key, bytes, attributes);
		this.#putNames(path, { ...noObjects, objects: [{ key, size: bytes.length }] });
	}

	open(path: string, mode: "read" | "write"): OpenFile {
		if (mode === "read") return this.#objects.open(path, this.objectsOf(path));
		if (!this.#names.exists(path)) this.#putNames(path, noObjects);
		return new ObjectsWriter(
			path,
			() => this.size(path),
			() => {
				const { key, attributes } = this.#newObject(path);
				const object = this.#objects.create(path, key, attributes);
				return { append: object.append, finish: () => this.addObject(path, { key, size: object.finish() }) };
			},
			() => {
				if (this.journal && this.objectsOf(path).length === 0) this.write(path, new Uint8Array());
			},
		);
	}

	list(path: string): string[] {
		return this.#names.list(path);
	}

	makeFolder(path: string): void {
		this.#names.makeFolder(path);
	}

	/** Puts an object at the end of a file. */
	addObject(path: string, object: StoredObject): void {
		const names = this.namesOf(path);
		this.#changeNames(path, { ...names, objects: [...names.objects, object] });
	}

	/** The same for an object that is there already, while its file may not be. */
	restoreObject(path: string, object: StoredObject): void {
		if (!this.#names.exists(path)) this.#putNames(path, noObjects);
		this.addObject(path, object);
	}

	rename(from: string, to: string, isNoted = true): void {
		if (isNoted) this.#note(to, this.journal?.rename(from, to));
		if (this.#names.exists(to) && !this.#names.isFolder(to)) this.#unlink(to);
		this.#names.rename(from, to);
	}

	/** Renames a file or a folder. What is there already under the new name stays, and what would replace it goes. */
	moveAgain(from: string, to: string, isNoted: boolean): void {
		if (!this.#names.exists(to)) {
			this.rename(from, to, isNoted);
			return;
		}
		if (isNoted) this.#note(to, this.journal?.rename(from, to));
		if (!this.#names.isFolder(from)) this.remove(from);
		else for (const name of this.#names.list(from)) this.moveAgain(`${from}/${name}`, `${to}/${name}`, false);
	}

	link(from: string, to: string, isNoted = true): void {
		if (isNoted) this.#note(to, this.journal?.link(from, to));
		const names = this.namesOf(from);
		this.#changeNames(from, { ...names, links: names.links + 1 });
		this.#names.link(from, to);
	}

	/** Takes a name away, and the objects with the last one. */
	#unlink(path: string): void {
		this.#objects.remove(this.#forget(path));
	}

	/** Takes a name away and gives the objects that nobody needs any more. */
	#forget(path: string): string[] {
		const names = this.namesOf(path);
		if (names.links > 0) this.#changeNames(path, { ...names, links: names.links - 1 });
		this.#names.remove(path);
		return names.links > 0 ? [] : names.objects.map(({ key }) => key);
	}

	remove(path: string): void {
		if (!this.#names.exists(path)) return;
		const unused: string[] = [];
		for (const file of this.filesIn(path)) unused.push(...this.#forget(file));
		this.#names.remove(path);
		this.#objects.remove(unused);
	}

	/** Removes names, but not the objects. */
	forget(path: string): void {
		this.#names.remove(path);
	}

	/** What is in a small file that is nothing but itself. */
	readName(path: string): Uint8Array {
		return this.#names.read(path);
	}

	/** Leaves a note in a new backup how many changes there were, so that it is possible to restore the state of now. */
	onFreeze(backup: string): void {
		this.#names.write(`${backup}/${REVISION}`, stringToBytes(String(this.journal?.revision ?? 0)));
	}

	/** A file itself, or all files in a folder and in those inside. */
	filesIn(path: string): string[] {
		if (path.startsWith("shadow/") && path.endsWith(`/${REVISION}`)) return [];
		if (!this.#names.isFolder(path)) return this.#names.exists(path) ? [path] : [];
		return this.#names.list(path).flatMap((name) => this.filesIn(path === "" ? name : `${path}/${name}`));
	}

	free(): number {
		return Number.POSITIVE_INFINITY;
	}

	capacity(): number {
		return Number.POSITIVE_INFINITY;
	}

	async prepare(path: string, all = false): Promise<void> {
		await this.#objects.keep(this.filesIn(path).flatMap((file) => (all || Objects.isSmall(file) ? this.objectsOf(file) : [])));
	}

	settle(path: string): Promise<void> {
		return this.#objects.settle(path);
	}

	room(): Promise<void> {
		return this.#objects.room();
	}
}
