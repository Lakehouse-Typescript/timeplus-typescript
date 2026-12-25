import type { Column } from "../../columns/index.ts";
import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { DictionaryArguments, Found } from "../dictionary.ts";
import { Fetches } from "../fetches.ts";
import { refuseRange } from "./checks.ts";
import { distinctKeys, type FetchedRows, FetchingDictionary, rowsOf } from "./fetching.ts";
import { registerLayouts } from "./registry.ts";

/** Keeps nothing, and asks the source for each block. */
class DirectDictionary extends FetchingDictionary {
	readonly #fetches = new Fetches<FetchedRows>();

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

	find(keys: readonly Column[], context: QueryContext): Found {
		const distinct = distinctKeys(keys, this.isSimple);
		const fetched = this.#fetches.get(distinct, context, `Rows of dictionary ${this.fullName}`, () => this.fetch(distinct));
		return { places: rowsOf(fetched, keys), column: (attribute) => fetched.columns[attribute]! };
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
