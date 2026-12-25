/** Names of C++ symbols as they are written in C++. */

import { Output } from "./nodes.ts";
import { Parser } from "./parser.ts";
import { NotMangled } from "./reader.ts";

/** Gives undefined if the text is not the name of a symbol or a type. */
export function demangle(symbol: string): string | undefined {
	try {
		const out = new Output();
		new Parser(symbol).parse().print(out);
		return out.text;
	} catch (error) {
		// Names that are nested too deeply or too long are not printed.
		if (error instanceof NotMangled || error instanceof RangeError) return undefined;
		throw error;
	}
}
