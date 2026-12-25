import type { Column } from "../../columns/index.ts";
import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { DictionaryArguments, Found } from "../dictionary.ts";
import { refuseRange } from "./checks.ts";
import { FetchingDictionary } from "./fetching.ts";
import { registerLayouts } from "./registry.ts";

/** Keeps nothing, and asks the source for each block. */
class DirectDictionary extends FetchingDictionary {
	constructor(args: DictionaryArguments) {
		super(args);
		if (!args.source.canLoadKeys) {
			throw new DbError("UNSUPPORTED_METHOD", `${this.fullName}: source cannot be used with DirectDictionary`);
		}
	}

	get typeName(): string {
		return this.isSimple ? "Direct" : "ComplexKeyDirect";
	}

	load(): void {}

	/** Of several rows with the same key the last one counts. */
	find(keys: readonly Column[], context: QueryContext): Found {
		const { rows, index, numbers, columns } = this.fetched(keys, context);
		const last = new Int32Array(index.size);
		for (let row = 0; row < rows; row++) last[numbers[row]!] = row;
		const places = index.find(keys, keys[0]!.size);
		for (let i = 0; i < places.length; i++) if (places[i]! >= 0) places[i] = last[places[i]!]!;
		return { places, columns };
	}

	/** Several attributes are looked up at once, but what is found counts for each. */
	protected override countLookups(names: readonly string[], found: Found, isLazy: boolean): void {
		super.countLookups(names, found, isLazy);
		this.count((1 - names.length) * found.places.length, 0);
	}

	read(): AsyncIterable<Block> {
		return this.source.loadAll();
	}

	get elementCount(): number {
		return 0;
	}

	get bytesAllocated(): number {
		return 0;
	}
}

registerLayouts("direct", (args) => {
	refuseRange(args);
	const { layout, hasLifetime } = args.config;
	if (hasLifetime) throw new DbError("BAD_ARGUMENTS", `'lifetime' parameter is redundant for the dictionary' of layout '${layout}'`);
	return new DirectDictionary(args);
});
