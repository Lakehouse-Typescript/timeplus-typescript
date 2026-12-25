import type { VectorArray, VectorKind } from "../columns/index.ts";

/** Columns and requests in plain objects and typed arrays, which can be sent to other threads. */

/** A column. Offsets start with 0 and are one more than there are rows. */
export type Wire =
	| { readonly kind: "number"; readonly data: VectorArray }
	| { readonly kind: "bool"; readonly data: Uint8Array }
	/** Milliseconds since 1970. */
	| { readonly kind: "date"; readonly data: Float64Array }
	/** Strings in UTF-8. */
	| { readonly kind: "text"; readonly offsets: Uint32Array; readonly chars: Uint8Array }
	| { readonly kind: "array"; readonly offsets: Uint32Array; readonly data: Wire }
	| { readonly kind: "nullable"; readonly nulls: Uint8Array; readonly data: Wire }
	| { readonly kind: "tuple"; readonly elements: readonly Wire[]; readonly size: number }
	/** Default values, whatever the function has returned. */
	| { readonly kind: "none"; readonly size: number };

/** What the values that a function returns are made into. */
export type Shape =
	| { readonly kind: "number"; readonly as: VectorKind }
	| { readonly kind: "text" }
	/** `name` is for messages. */
	| { readonly kind: "date"; readonly name: string }
	| { readonly kind: "array"; readonly of: Shape }
	| { readonly kind: "nullable"; readonly of: Shape }
	| { readonly kind: "tuple"; readonly names: readonly string[]; readonly of: readonly Shape[] }
	/** Values that cannot be made out of those of JavaScript. Each becomes the default of the type. */
	| { readonly kind: "unknown" }
	/** Nobody looks at what the function returns. */
	| { readonly kind: "none" };

/** A function of the code that is called before all others. */
export interface Hook {
	readonly name: string;
	readonly args: readonly string[];
	/** Why it cannot be called. */
	readonly problem?: string;
}

interface Code {
	readonly name: string;
	/** Python takes the bytes. */
	readonly source: string | Uint8Array;
	readonly isAggregate: boolean;
	readonly hook?: Hook | undefined;
}

/** Asks something of the code of one function. States of aggregate functions have numbers that the asker chooses. */
export type CodeRequest<Column = Wire, Result = Shape> =
	/** Must come first. */
	| ({ readonly do: "load"; readonly result: Result } & Code)
	/** Only looks at the code. */
	| ({ readonly do: "check" } & Code)
	| { readonly do: "call"; readonly args: readonly Column[] }
	| { readonly do: "create"; readonly states: Uint32Array }
	/** Rows come in the order of the states; those of state `i` end at `ends[i]`. `isGrouped` if there may be several states. */
	| {
			readonly do: "process";
			readonly states: Uint32Array;
			readonly ends: Uint32Array;
			readonly args: readonly Column[];
			readonly isGrouped: boolean;
	  }
	| { readonly do: "finalize"; readonly states: Uint32Array }
	| { readonly do: "serialize"; readonly states: Uint32Array; readonly isForMerge?: boolean }
	| { readonly do: "deserialize"; readonly states: Uint32Array; readonly data: Column }
	/** Adds each state of `from` to the one of `states` at the same place. They can be those of another program. */
	| { readonly do: "merge"; readonly states: Uint32Array; readonly from: Uint32Array; readonly program?: number | undefined }
	/** The same with states from elsewhere, as `serialize` has given them. */
	| { readonly do: "mergeSaved"; readonly states: Uint32Array; readonly data: Column }
	| { readonly do: "drop"; readonly states: Uint32Array };

/** What code asks of the engine while it runs. The dictionaries are named as the code does. */
export type CodeQuestion =
	| { readonly ask: "open"; readonly dictionary: string }
	/** Looks up keys. `names` are the columns that are wanted, of the key or attributes. */
	| { readonly ask: "find"; readonly dictionary: string; readonly keys: readonly Wire[]; readonly names: readonly string[] }
	/** Writes rows into the table behind the dictionary. The columns are those of {@link OpenDictionary.stored}. */
	| { readonly ask: "insert"; readonly dictionary: string; readonly columns: readonly Wire[]; readonly count: number };

export interface OpenDictionary {
	/** The key is a number. */
	readonly isSimple: boolean;
	readonly keys: readonly { readonly name: string; readonly shape: Shape }[];
	/** Names of all columns that a lookup gives. */
	readonly columns: readonly string[];
	/** The columns of the table behind it. */
	readonly stored: readonly { readonly name: string; readonly shape: Shape }[];
	readonly count: number;
}

export type QuestionAnswer =
	| { readonly kind: "open"; readonly dictionary: OpenDictionary }
	/** `found` has 0 for keys that are not there, if that matters. A name that is not known has no column. */
	| { readonly kind: "found"; readonly found?: Uint8Array | undefined; readonly columns: readonly (Wire | undefined)[] }
	| { readonly kind: "inserted"; readonly isDone: boolean }
	/** What the code gets to see as an error. */
	| { readonly kind: "problem"; readonly text: string };

export interface CodeResponse<Column = Wire> {
	readonly error?: { readonly code: string; readonly message: string };
	/** Rows that a function has returned, or states as strings. */
	readonly data?: Column;
	/** Of `process`: how many results each state has ready. Of `finalize`: how many rows each state has given. */
	readonly counts?: Uint32Array;
	/** Of `check`: the function says itself when it has results. */
	readonly ownEmit?: boolean;
	/** What the code has written with `console.log`. */
	readonly log?: readonly string[];
}
