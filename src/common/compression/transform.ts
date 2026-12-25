/** Compresses or decompresses bytes that come in parts. */
export interface ByteTransform {
	/** Takes more bytes and gives the ones that are ready, maybe none. */
	push(chunk: Uint8Array): Uint8Array;
	/** Says that no more bytes come, and gives the rest. */
	finish(): Uint8Array;
}

export const NO_BYTES = new Uint8Array(0);

/** Input that is not used yet: `bytes[start, end)`. */
export class PendingInput {
	bytes: Uint8Array = NO_BYTES;
	start = 0;
	end = 0;

	get size(): number {
		return this.end - this.start;
	}

	/** Puts a chunk behind the rest of the others. The chunk itself is used if there is no rest. */
	append(chunk: Uint8Array): void {
		const size = this.size;
		if (size === 0) {
			this.bytes = chunk;
			this.start = 0;
			this.end = chunk.length;
			return;
		}
		const bytes = new Uint8Array(size + chunk.length);
		bytes.set(this.bytes.subarray(this.start, this.end));
		bytes.set(chunk, size);
		this.bytes = bytes;
		this.start = 0;
		this.end = bytes.length;
	}
}

/** Output of a decompressor, which can look back at the bytes it made before. */
export class OutputWindow {
	bytes: Uint8Array;
	/** The end of the output so far. */
	end = 0;
	/** The first byte that matches may use. */
	floor = 0;
	#taken = 0;

	constructor(size = 1 << 16) {
		this.bytes = new Uint8Array(size);
	}

	/** Makes room for `size` more bytes; the last `keep` bytes stay. */
	reserve(size: number, keep: number): void {
		if (this.end + size <= this.bytes.length) return;
		const first = Math.max(Math.min(this.#taken, this.end - keep), 0);
		const needed = this.end - first + size;
		// Moving the bytes only pays if the room it gives lasts for a while.
		if (first >= this.bytes.length >> 1 && needed <= this.bytes.length) this.bytes.copyWithin(0, first, this.end);
		else {
			const bytes = new Uint8Array(Math.max(needed, Math.min(this.bytes.length * 2, needed + keep + (1 << 20))));
			bytes.set(this.bytes.subarray(first, this.end));
			this.bytes = bytes;
		}
		this.end -= first;
		this.#taken -= first;
		this.floor = Math.max(this.floor - first, 0);
	}

	/** The bytes that were added since the last call. */
	take(): Uint8Array {
		const bytes = this.bytes.slice(this.#taken, this.end);
		this.#taken = this.end;
		return bytes;
	}

	get untaken(): number {
		return this.end - this.#taken;
	}
}

export function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
	if (parts.length === 1) return parts[0]!;
	let size = 0;
	for (const part of parts) size += part.length;
	const all = new Uint8Array(size);
	let at = 0;
	for (const part of parts) {
		all.set(part, at);
		at += part.length;
	}
	return all;
}

/** Runs all bytes through a transform. */
export function transformAll(transform: ByteTransform, bytes: Uint8Array): Uint8Array {
	const first = transform.push(bytes);
	const rest = transform.finish();
	return rest.length === 0 ? first : first.length === 0 ? rest : joinBytes([first, rest]);
}
