import { add, high, mulFold, viewOf } from "../../common/hash/words.ts";

/** The hash of keys that chooses a partition: the one of strings in Boost since version 1.81, without its highest bits. */

const [stepLow, stepHigh] = [0x7f4a7c15, 0x9e3779b9];
/** The square of the step. */
const [factorLow, factorHigh] = [0xce4859b9, 0xdf442d22];

mulFold(stepLow, stepHigh, factorLow, factorHigh);
/** What the count of steps begins with. */
const startHigh = high;
const startLow = mulFold(stepLow, stepHigh, factorLow, factorHigh);

export function hashKey(key: Uint8Array): number {
	const { length } = key;
	const view = viewOf(key);
	let wl = startLow;
	let wh = startHigh;
	let low = wl ^ length;
	let top = wh;
	const mix = (l: number, h: number): void => {
		wl = add(wl, wh, stepLow, stepHigh);
		wh = high;
		const sum = add(l, h, wl, wh);
		low ^= mulFold(sum, high, factorLow, factorHigh);
		top ^= high;
	};
	let at = 0;
	for (; at + 8 <= length; at += 8) mix(view.getInt32(at, true), view.getInt32(at + 4, true));
	const rest = length - at;
	if (rest >= 4) {
		const last = view.getInt32(length - 4, true);
		const shift = (rest - 4) * 8;
		mix(view.getInt32(at, true) | (last << shift), shift === 0 ? 0 : last >>> (32 - shift));
	} else {
		let word = 0;
		for (let i = 0; i < rest; i++) word |= key[at + i]! << (8 * i);
		mix(word, 0);
	}
	const sum = add(low, top, wl, wh);
	return mulFold(sum, high, factorLow, factorHigh) & 0x7fffffff;
}
