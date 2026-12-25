/** Filters of xz, which change bytes so that they compress better, and change them back. */

/** Changes `bytes[0, size)` in place, and gives how many of them are final. The other ones come again, with more behind them. */
export type Filter = (bytes: Uint8Array, size: number) => number;

/** `position` is where the bytes begin in the text; `sign` is 1 to compress and -1 to decompress. */
type Convert = (bytes: Uint8Array, at: number, position: number, sign: number) => void;

/** Filters for code whose instructions have a fixed size: addresses of jumps become the same number for the same target. */
const fixedFilter =
	(width: number, step: number, convert: Convert) =>
	(start: number, sign: number): Filter => {
		let position = start;
		return (bytes, size) => {
			let at = 0;
			for (; at + width <= size; at += step) convert(bytes, at, position + at, sign);
			position = (position + at) | 0;
			return at;
		};
	};

const convertPowerPc: Convert = (bytes, at, position, sign) => {
	if (bytes[at]! >> 2 !== 0x12 || (bytes[at + 3]! & 3) !== 1) return;
	const source = ((bytes[at]! & 3) << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | (bytes[at + 3]! & ~3);
	const target = source + sign * position;
	bytes[at] = 0x48 | ((target >> 24) & 3);
	bytes[at + 1] = target >> 16;
	bytes[at + 2] = target >> 8;
	bytes[at + 3] = 1 | (target & ~3);
};

const convertArm: Convert = (bytes, at, position, sign) => {
	if (bytes[at + 3] !== 0xeb) return;
	const source = (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16)) << 2;
	const target = (source + sign * (position + 8)) >>> 2;
	bytes[at] = target;
	bytes[at + 1] = target >> 8;
	bytes[at + 2] = target >> 16;
};

const convertSparc: Convert = (bytes, at, position, sign) => {
	const [first, second] = [bytes[at]!, bytes[at + 1]! & 0xc0];
	if (!(first === 0x40 && second === 0) && !(first === 0x7f && second === 0xc0)) return;
	const source = ((first << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) << 2;
	const short = (source + sign * position) >>> 2;
	const target = ((-((short >>> 22) & 1) << 22) & 0x3fffffff) | (short & 0x3fffff) | 0x40000000;
	for (let i = 0; i < 4; i++) bytes[at + i] = target >> (24 - 8 * i);
};

/** Which of the three instructions of a bundle can be jumps, for each kind of bundle. */
const itaniumJumps = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 4, 6, 6, 0, 0, 7, 7, 4, 4, 0, 0, 4, 4, 0, 0];

const convertItanium: Convert = (bytes, at, position, sign) => {
	const jumps = itaniumJumps[bytes[at]! & 31]!;
	for (let slot = 0; slot < 3; slot++) {
		if (((jumps >> slot) & 1) === 0) continue;
		const bit = 5 + 41 * slot;
		const first = at + (bit >> 3);
		const rest = BigInt(bit & 7);
		let word = 0n;
		for (let i = 5; i >= 0; i--) word = (word << 8n) | BigInt(bytes[first + i]!);
		let instruction = word >> rest;
		if (((instruction >> 37n) & 15n) !== 5n || ((instruction >> 9n) & 7n) !== 0n) continue;
		const source = (Number((instruction >> 13n) & 0xfffffn) | (Number((instruction >> 36n) & 1n) << 20)) << 4;
		const target = BigInt((source + sign * position) >>> 4);
		instruction &= ~(0x8fffffn << 13n);
		instruction |= ((target & 0xfffffn) << 13n) | ((target & 0x100000n) << 16n);
		word = (word & ((1n << rest) - 1n)) | (instruction << rest);
		for (let i = 0; i < 6; i++) bytes[first + i] = Number((word >> BigInt(8 * i)) & 255n);
	}
};

/** Jumps of ARM in thumb mode have two halves, and may begin at every second byte. */
const thumbFilter = (start: number, sign: number): Filter => {
	let position = start;
	return (bytes, size) => {
		let at = 0;
		for (; at + 4 <= size; at += 2) {
			if ((bytes[at + 1]! & 0xf8) !== 0xf0 || (bytes[at + 3]! & 0xf8) !== 0xf8) continue;
			const source = (((bytes[at + 1]! & 7) << 19) | (bytes[at]! << 11) | ((bytes[at + 3]! & 7) << 8) | bytes[at + 2]!) << 1;
			const target = (source + sign * (position + at + 4)) >>> 1;
			bytes[at + 1] = 0xf0 | ((target >> 19) & 7);
			bytes[at] = target >> 11;
			bytes[at + 3] = 0xf8 | ((target >> 8) & 7);
			bytes[at + 2] = target;
			at += 2;
		}
		position = (position + at) | 0;
		return at;
	};
};

const isEdge = (byte: number): boolean => byte === 0 || byte === 255;
/** For the bytes before that looked like jumps: whether this one can be one, and which byte of the address they would be in. */
const canBeJump = [true, true, true, false, true, false, false, false];
const overlaps = [0, 1, 2, 2, 3, 3, 3, 3];

/** Jumps and calls of x86, which begin anywhere. */
const x86Filter = (start: number, sign: number): Filter => {
	let position = start;
	let mask = 0;
	let last = -5;
	return (bytes, size) => {
		if (size < 5) return 0;
		if (position - last > 5) last = position - 5;
		let at = 0;
		while (at <= size - 5) {
			if ((bytes[at]! & 0xfe) !== 0xe8) {
				at++;
				continue;
			}
			const distance = position + at - last;
			last = position + at;
			if (distance > 5) mask = 0;
			else for (let i = 0; i < distance; i++) mask = (mask & 0x77) << 1;
			let edge = bytes[at + 4]!;
			if (!isEdge(edge) || !canBeJump[(mask >> 1) & 7] || mask >> 1 >= 16) {
				at++;
				mask |= isEdge(edge) ? 0x11 : 1;
				continue;
			}
			let source = (edge << 24) | (bytes[at + 3]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 1]!;
			let target: number;
			for (;;) {
				target = (source + sign * (position + at + 5)) | 0;
				if (mask === 0) break;
				const shift = 8 * overlaps[mask >> 1]!;
				edge = (target >>> (24 - shift)) & 255;
				if (!isEdge(edge)) break;
				source = target ^ (2 ** (32 - shift) - 1);
			}
			bytes[at + 4] = -((target >>> 24) & 1);
			bytes[at + 3] = target >> 16;
			bytes[at + 2] = target >> 8;
			bytes[at + 1] = target;
			at += 5;
			mask = 0;
		}
		position += at;
		return at;
	};
};

/** Each byte becomes the difference to one some bytes before, or the sum again. */
export function deltaFilter(distance: number, sign: number): Filter {
	const history = new Uint8Array(distance);
	let next = 0;
	return (bytes, size) => {
		for (let i = 0; i < size; i++) {
			const byte = bytes[i]!;
			const result = byte - sign * history[next]!;
			bytes[i] = result;
			history[next] = sign > 0 ? byte : result;
			next = next + 1 === distance ? 0 : next + 1;
		}
		return size;
	};
}

export interface BranchFilter {
	/** The number that the start of the text must be a multiple of. */
	readonly alignment: number;
	make(start: number, sign: number): Filter;
}

/** Filters by their numbers in xz. */
export const branchFilters: Readonly<Record<number, BranchFilter>> = {
	4: { alignment: 1, make: x86Filter },
	5: { alignment: 4, make: fixedFilter(4, 4, convertPowerPc) },
	6: { alignment: 16, make: fixedFilter(16, 16, convertItanium) },
	7: { alignment: 4, make: fixedFilter(4, 4, convertArm) },
	8: { alignment: 2, make: thumbFilter },
	9: { alignment: 4, make: fixedFilter(4, 4, convertSparc) },
};
