import type { ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { Watermark } from "../processors/chunk.ts";
import { type WindowOfBuckets, WindowTimes } from "./window-times.ts";
import type { SessionWindow } from "./windows.ts";

interface Session {
	readonly id: bigint;
	/** Times; 0 if there is no row yet. */
	start: bigint;
	end: bigint;
	/** A row at this time or later is not in the session any more. */
	timeout: bigint;
	limit: bigint;
	active: boolean;
}

/** Rows that belong to the same session. */
export interface SessionRows {
	readonly id: bigint;
	/** Numbers of the rows. */
	readonly rows: Uint32Array;
}

/** What a row needs to be put into a session. */
export interface SessionColumns {
	readonly times: ColumnVector;
	/** 1 for rows that may start a session, and for those that end one. */
	readonly starts: ColumnVector;
	readonly ends: ColumnVector;
}

/** Puts rows into the sessions of `session(…)` one after the other. All but the last session have ended. */
export class Sessions {
	readonly #window: SessionWindow;
	readonly #timeoutOf: (time: bigint) => bigint;
	readonly #limitOf: (time: bigint) => bigint;
	#list: Session[] = [];

	constructor(window: SessionWindow) {
		const times = new WindowTimes(window);
		this.#window = window;
		this.#timeoutOf = times.mover(window.timeout);
		this.#limitOf = times.mover(window.longest);
	}

	/** A row that ends one session and starts the next can be in both, and rows outside of sessions are in none. */
	assign({ times, starts, ends }: SessionColumns): SessionRows[] {
		const { includeStart, includeEnd } = this.#window;
		const { data } = times;
		const pieces: { id: bigint; rows: number[] }[] = [];
		let session = this.#list.at(-1);
		let row = 0;
		let time = 0n;

		const keep = (): void => {
			if (session!.start === 0n) session!.start = time;
			if (time >= session!.end) {
				session!.end = time + 1n;
				session!.timeout = this.#timeoutOf(time);
			}
			const last = pieces.at(-1);
			if (last?.id === session!.id) last.rows.push(row);
			else pieces.push({ id: session!.id, rows: [row] });
		};
		const open = (): void => {
			// A session that has got no row is used again.
			if (session?.start !== 0n) {
				session = { id: (this.#list.at(-1)?.id ?? 0n) + 1n, start: 0n, end: 0n, timeout: 0n, limit: 0n, active: true };
				this.#list.push(session);
			}
			session.active = true;
			session.timeout = this.#timeoutOf(time);
			session.limit = this.#limitOf(time);
			if (includeStart) keep();
		};
		const close = (end: bigint): void => {
			session!.end = end;
			session!.active = false;
		};

		for (; row < data.length; row++) {
			time = BigInt(data[row]!);
			const isEnd = ends.data[row] !== 0;
			if (session?.active) {
				if (time >= session.limit) close(session.limit);
				else if (time >= session.timeout) close(session.timeout);
				else {
					if (!isEnd || includeEnd) keep();
					else if (time > session.end) session.end = time;
					if (!isEnd) continue;
					session.active = false;
				}
			}
			if (starts.data[row] !== 0) open();
		}
		return pieces.map(({ id, rows }) => ({ id, rows: Uint32Array.from(rows) }));
	}

	get empty(): boolean {
		return this.#list.length === 0;
	}

	/** Ends the last session because no rows have come for too long. */
	endLast(): void {
		const last = this.#list.at(-1);
		if (last) last.active = false;
	}

	/** End of the last session that has ended. */
	get lastEnd(): bigint | undefined {
		return this.#list.findLast(({ active }) => !active)?.end;
	}

	get firstStart(): bigint {
		return this.#list[0]!.start;
	}

	windows(): WindowOfBuckets[] {
		return this.#list.map(({ id, start, end }) => ({ start, end, buckets: [id] }));
	}

	/** Forgets the sessions before a watermark. Returns the last of them, or -1. */
	removeExpired(watermark: Watermark): bigint {
		let last = -1n;
		while (this.#list.length > 0 && !(this.#list[0]!.active && this.#list[0]!.end > watermark)) last = this.#list.shift()!.id;
		return last;
	}

	save(output: ByteWriter): void {
		output.varUInt(this.#list.length);
		for (const { id, start, end, timeout, limit, active } of this.#list) {
			for (const value of [id, start, end, timeout, limit]) output.u64(value);
			output.u8(active ? 1 : 0);
		}
	}

	load(input: ByteReader): void {
		this.#list = Array.from({ length: input.varUInt() }, () => {
			const [id, start, end, timeout, limit] = [input.i64(), input.i64(), input.i64(), input.i64(), input.i64()];
			return { id, start, end, timeout, limit, active: input.u8() === 1 };
		});
	}
}
