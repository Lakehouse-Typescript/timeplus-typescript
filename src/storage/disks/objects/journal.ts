import type { Attributes } from "./storage.ts";

/** The version of what objects say about their files that this code writes. */
export const SCHEMA_VERSION = 1;
export const SCHEMA_VERSION_OBJECT = ".SCHEMA_VERSION";
/** Folder with an object for each change that touches no file. */
export const OPERATIONS = "operations/";

const bitsOf = (revision: number): string => revision.toString(2).padStart(64, "0");

/** Key of a file or an operation: `…/r<revision in binary>(-<host>)-<operation>`. */
const keyPattern = /^.*\/r(\d+)(?:-[\w.-]+)?-(\w+)$/s;

/** The number of a change and what it was. The number is 0 if the key does not say it. */
export function readKey(key: string): { readonly revision: number; readonly operation: string } {
	const [, bits = "", operation = ""] = keyPattern.exec(key) ?? [];
	return { revision: bits === "" ? 0 : Number.parseInt(bits, 2), operation };
}

/** An object to be written. */
export interface JournalObject {
	readonly key: string;
	readonly attributes: Attributes;
}

/**
 * Says in the storage itself which file an object belongs to, and how files were renamed and linked since. So it is possible to make the
 * small files again that this machine has: Proton's setting `send_metadata`.
 */
export class Journal {
	/** The number of the last change. */
	revision = 0;
	readonly #prefix: string;
	readonly #host: string;

	/** `prefix` is what all keys of the disk start with, and `host` the name of this machine. */
	constructor(prefix: string, host: string) {
		this.#prefix = prefix;
		this.#host = host;
	}

	/** The object of a file. `key` is the one that it would have without a journal. */
	file(path: string, key: string): JournalObject {
		const rest = key.slice(this.#prefix.length);
		return { key: `${this.#prefix}r${bitsOf(++this.revision)}-file-${rest}`, attributes: { path } };
	}

	#operation(name: string, attributes: Attributes): JournalObject {
		return { key: `${this.#prefix}${OPERATIONS}r${bitsOf(++this.revision)}-${this.#host}-${name}`, attributes };
	}

	rename(from: string, to: string): JournalObject {
		return this.#operation("rename", { from_path: from, to_path: to });
	}

	/** Frozen parts are not worth an entry. */
	link(from: string, to: string): JournalObject | undefined {
		return to.startsWith("shadow/") ? undefined : this.#operation("hardlink", { src_path: from, dst_path: to });
	}
}
