import type { VectorArray } from "../../columns/index.ts";

/** What stands for an offset if a time does not know how far from UTC it is. */
export const NO_ZONE = 2 ** 31 - 1;

/** A column as the kernel in Python takes and gives it. Offsets start with 0 and are one more than there are rows. */
export type PythonWire =
	| { readonly kind: "number"; readonly data: VectorArray }
	| { readonly kind: "bool"; readonly data: Uint8Array }
	/** Days since 1970. */
	| { readonly kind: "days"; readonly data: Int32Array }
	/**
	 * What the clock shows, in seconds since 1970 began there, with a part of microseconds. Arguments all have the same zone, and
	 * results offsets of their own.
	 */
	| {
			readonly kind: "time";
			readonly data: Float64Array;
			readonly micros: Int32Array;
			readonly zone?: string;
			readonly zoneOffset?: number;
			readonly offsets?: Int32Array;
	  }
	| { readonly kind: "text"; readonly offsets: Uint32Array; readonly chars: Uint8Array }
	| { readonly kind: "array"; readonly offsets: Uint32Array; readonly data: PythonWire }
	| { readonly kind: "map"; readonly offsets: Uint32Array; readonly keys: PythonWire; readonly values: PythonWire }
	| { readonly kind: "nullable"; readonly nulls: Uint8Array; readonly data: PythonWire }
	| { readonly kind: "tuple"; readonly elements: readonly PythonWire[]; readonly size: number }
	/** Values that Python functions cannot take. `type` is for the message. */
	| { readonly kind: "unknown"; readonly type: string; readonly size: number }
	/** Default values, whatever the function has returned. */
	| { readonly kind: "none"; readonly size: number };

/** What the values that a function returns are made into. */
export type PythonShape =
	/** `code` is one of the letters of the module `array`. */
	| { readonly kind: "integer" | "float"; readonly code: string }
	| { readonly kind: "bool" | "text" }
	/** `name` is for messages. */
	| { readonly kind: "days"; readonly name: string }
	/** `isNano`: there are billionths of seconds, which do not reach beyond the year 2262. */
	| { readonly kind: "time"; readonly name: string; readonly isNano: boolean }
	| { readonly kind: "array" | "nullable"; readonly of: PythonShape }
	| { readonly kind: "tuple"; readonly of: readonly PythonShape[] }
	| { readonly kind: "map"; readonly keys: PythonShape; readonly values: PythonShape }
	/** Values that cannot be made. */
	| { readonly kind: "unknown"; readonly type: string }
	/** Nobody looks at what the function returns. */
	| { readonly kind: "none" };
