import type { Files } from "../files.ts";

/** What `system.disks` tells about a disk apart from its size. */
export interface DiskKind {
	readonly type: "Local" | "Memory" | "ObjectStorage";
	/** Where the contents of files are, if they are objects of some storage. */
	readonly storage?: "S3" | "Local" | "Web" | undefined;
	/** Where the names of files are kept, if the storage has just objects. */
	readonly metadata?: "Local" | "Plain" | "PlainRewritable" | "StaticWeb" | undefined;
	readonly encrypted?: boolean;
	readonly readOnly?: boolean;
	/** Files stay as they were written: they are not moved, linked or changed. */
	readonly writeOnce?: boolean;
	readonly remote?: boolean;
	/** The folder with copies of what was read from far away. */
	readonly cache?: string | undefined;
}

export interface DiskOptions {
	readonly name: string;
	readonly files: Files;
	/** The folder as the machine has it, with a slash at the end. */
	readonly path: string;
	readonly kind: DiskKind;
	/** Bytes that are left free. */
	readonly keepFree?: number;
	/** The disk that this one changes in some way. Space is taken from that. */
	readonly inner?: Disk | undefined;
}

/** Space on a disk that something else must not take before it is written. */
export class Reservation {
	readonly disk: Disk;
	readonly bytes: number;
	#release: (() => void) | undefined;

	constructor(disk: Disk, bytes: number, release: () => void) {
		this.disk = disk;
		this.bytes = bytes;
		this.#release = release;
	}

	/** Gives the space back. */
	release(): void {
		this.#release?.();
		this.#release = undefined;
	}
}

/** A place where tables can keep their data, under a name. */
export class Disk {
	readonly name: string;
	readonly files: Files;
	readonly path: string;
	readonly kind: DiskKind;
	readonly keepFree: number;
	readonly inner: Disk | undefined;
	/** It was made with a statement and is not from the configuration. */
	isCustom = false;
	#reserved = 0;

	constructor({ name, files, path, kind, keepFree = 0, inner }: DiskOptions) {
		this.name = name;
		this.files = files;
		this.path = path;
		this.kind = kind;
		this.keepFree = keepFree;
		this.inner = inner;
	}

	/** Files stay as they are. */
	get isFixed(): boolean {
		return this.kind.readOnly === true || this.kind.writeOnce === true;
	}

	/** A file can have several names, so that parts can be made of the files of others. */
	get hasLinks(): boolean {
		return !this.kind.metadata?.startsWith("Plain") && !this.isFixed;
	}

	/** Name of the kind of storage that `system.part_log` has. */
	get storageType(): string {
		const { type, storage } = this.kind;
		if (type !== "ObjectStorage") return type.toLowerCase();
		return storage === "Local" ? "local_blob_storage" : (storage ?? "none").toLowerCase();
	}

	/** Bytes that can still be written, whether somebody has reserved them or not. */
	get free(): number {
		return Math.max(0, this.files.free() - this.keepFree);
	}

	get total(): number {
		return Math.max(0, this.files.capacity() - this.keepFree);
	}

	/** Bytes that nobody has reserved. */
	get unreserved(): number {
		return this.inner ? this.inner.unreserved : Math.max(0, this.free - this.#reserved);
	}

	/** Called before parts are linked in the folder of a backup. */
	onFreeze(_backup: string): void {}

	/** Called when nobody uses the disk any more. */
	close(): void {
		this.files.close?.();
	}

	/** Keeps space free for something that is about to be written. Gives nothing if there is too little. */
	reserve(bytes: number): Reservation | undefined {
		if (this.inner) {
			const inner = this.inner.reserve(bytes);
			return inner && new Reservation(this, bytes, () => inner.release());
		}
		if (this.kind.readOnly || (bytes > 0 && this.unreserved < bytes)) return undefined;
		this.#reserved += bytes;
		return new Reservation(this, bytes, () => {
			this.#reserved -= bytes;
		});
	}
}
