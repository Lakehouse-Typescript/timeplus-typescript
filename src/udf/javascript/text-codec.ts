/** Turns columns of UTF-8 into strings and back. Its text is sent to other threads, so it uses nothing from outside of itself. */
export function textCodec() {
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	const encoder = new TextEncoder();

	return {
		decode(chars: Uint8Array, offsets: Uint32Array, start: number, end: number, target: string[]): void {
			const first = offsets[start]!;
			const all = decoder.decode(chars.subarray(first, offsets[end]!));
			// Without letters beyond ASCII, the offsets are right for the text too.
			const isAscii = all.length === offsets[end]! - first;
			for (let row = start; row < end; row++) {
				const from = offsets[row]!;
				const to = offsets[row + 1]!;
				target[row - start] = isAscii ? all.slice(from - first, to - first) : decoder.decode(chars.subarray(from, to));
			}
		},

		encode(strings: readonly string[]): { offsets: Uint32Array; chars: Uint8Array } {
			const offsets = new Uint32Array(strings.length + 1);
			let all = "";
			for (let i = 0; i < strings.length; i++) {
				all += strings[i];
				offsets[i + 1] = all.length;
			}
			const chars = encoder.encode(all);
			if (chars.length === all.length) return { offsets, chars };
			const target = new Uint8Array(all.length * 3);
			for (let i = 0, size = 0; i < strings.length; i++) {
				size += encoder.encodeInto(strings[i]!, target.subarray(size)).written;
				offsets[i + 1] = size;
			}
			return { offsets, chars: target.slice(0, offsets[strings.length]) };
		},
	};
}
