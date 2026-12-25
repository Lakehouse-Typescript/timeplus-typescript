/**
 * Loops that are much faster in WebAssembly than in JavaScript. Their source is in `scripts/kernels`. Whoever uses one also has to be able
 * to do without it, since some pages do not allow WebAssembly and old browsers do not know all of its instructions.
 */
import { module } from "./module.ts";

interface Exports {
	readonly memory: { readonly buffer: ArrayBuffer; grow(pages: number): number };
	city_mix(state: number, start: number, end: number): void;
	days_write(start: number, count: number, at: number): void;
	decimals_write(start: number, count: number, scale: number, zeros: number, ends: number, at: number): number;
	floats_write(start: number, count: number, isSingle: number, powers: number, note: number, ends: number, at: number): number;
	int_hash_32(start: number, count: number, saltLow: number, saltHigh: number, at: number): void;
	int_hash_64(start: number, count: number, saltLow: number, saltHigh: number): void;
	integers_write(start: number, count: number, isSigned: number, ends: number, at: number): number;
	json_find(offsets: number, count: number, chars: number, path: number, steps: number, at: number): void;
	lz4_decode(start: number, end: number, at: number, limit: number): number;
	lz4_encode(start: number, end: number, table: number, at: number): number;
	lz4_encode_high(start: number, end: number, table: number, at: number, attempts: number): number;
	rows_join(cells: number, count: number, rows: number, tail: number, size: number, at: number): number;
	texts_escape(offsets: number, count: number, chars: number, rules: number, low: number, marks: number, ends: number, at: number): number;
	texts_gather(rows: number, count: number, offsets: number, chars: number, at: number): void;
	texts_join(parts: number, count: number, rows: number, ends: number, at: number): void;
	texts_search(offsets: number, count: number, chars: number, text: number, size: number, direction: number): number;
	texts_write(offsets: number, rows: number, chars: number, at: number): number;
	times_write(start: number, count: number, shifts: number, scale: number, at: number): void;
	texts_read(start: number, end: number, rows: number, base: number, ends: number, at: number, result: number): number;
}

declare const WebAssembly: {
	readonly Module: new (bytes: Uint8Array) => object;
	readonly Instance: new (module: object) => { readonly exports: unknown };
};

const PAGE = 1 << 16;

export interface Kernels {
	readonly run: Exports;
	/** The memory of the kernels with at least `size` bytes. All of them use the same, so nothing stays there for long. */
	bytes(size: number): Uint8Array;
}

function makeKernels(): Kernels {
	const code = Uint8Array.from(atob(module), (char) => char.charCodeAt(0));
	const run = new WebAssembly.Instance(new WebAssembly.Module(code)).exports as Exports;
	let memory = new Uint8Array(run.memory.buffer);
	return {
		run,
		bytes(size) {
			if (size > MOST_KEPT) freeLater();
			if (memory.length < size) {
				run.memory.grow(Math.ceil((size - memory.length) / PAGE));
				memory = new Uint8Array(run.memory.buffer);
			}
			return memory;
		},
	};
}

let made: Kernels | undefined;
let isTried = false;

/** WebAssembly cannot give back a part of its memory, so more than this is given back as a whole when nothing has needed it for a while. */
const MOST_KEPT = 1 << 26;
const WHILE = 2000;
let isNeeded = false;
let watch: ReturnType<typeof setInterval> | undefined;

function freeLater(): void {
	isNeeded = true;
	if (watch !== undefined) return;
	watch = setInterval(() => {
		if (isNeeded) {
			isNeeded = false;
			return;
		}
		clearInterval(watch);
		watch = undefined;
		if (made) made = makeKernels();
	}, WHILE);
	// Node.js may end meanwhile.
	(watch as { unref?: () => void }).unref?.();
}

/** Undefined where WebAssembly cannot be used. */
export function kernels(): Kernels | undefined {
	if (!isTried) useKernels(true);
	return made;
}

/** Tests use this to compare results with and without kernels. */
export function useKernels(use: boolean): void {
	isTried = true;
	made = undefined;
	if (!use) return;
	try {
		made = makeKernels();
	} catch {}
}
