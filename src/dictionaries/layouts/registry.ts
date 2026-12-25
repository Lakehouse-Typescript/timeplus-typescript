import { DbError } from "../../common/errors.ts";
import type { Dictionary, DictionaryArguments } from "../dictionary.ts";

type DictionaryMaker = (args: DictionaryArguments) => Dictionary;

interface Layout {
	/** Keys can be anything, and not just one number of 64 bits. */
	readonly isComplex: boolean;
	/** There is a layout for complex keys that works in the same way. */
	readonly hasComplex: boolean;
	readonly make: DictionaryMaker;
}

const layouts = new Map<string, Layout>();

/** The layout that takes the place of a simple one if the key is not a number. */
const complexName = (name: string): string => `complex_key_${name}`;

/** Makes a layout known for keys that are one number, by its name in `LAYOUT(NAME(…))` in lower case. */
export function registerSimpleLayout(name: string, make: DictionaryMaker, options: { readonly hasComplex: boolean }): void {
	layouts.set(name, { isComplex: false, ...options, make });
}

/** Makes a layout known for keys of any kind. */
export function registerComplexLayout(name: string, make: DictionaryMaker): void {
	layouts.set(name, { isComplex: true, hasComplex: false, make });
}

/** Two layouts that differ only in their keys. The names of the second one begins with `complex_key_`. */
export function registerLayouts(name: string, make: DictionaryMaker): void {
	registerSimpleLayout(name, make, { hasComplex: true });
	registerComplexLayout(complexName(name), make);
}

export function findLayout(name: string): Layout {
	const layout = layouts.get(name);
	if (layout) return layout;
	throw new DbError("UNKNOWN_ELEMENT_IN_CONFIG", `Unknown dictionary layout type: ${name}`);
}

export const hasLayout = (name: string): boolean => layouts.has(name);

/** Name of the layout for complex keys that belongs to a simple one, if there is one. */
export const complexNameOf = (name: string): string | undefined => (findLayout(name).hasComplex ? complexName(name) : undefined);
