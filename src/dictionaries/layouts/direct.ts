import type { Column } from "../../columns/index.ts";
import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { KeyValueMatches } from "../../processors/join/key-value-join.ts";
import type { DictionaryArguments, Found } from "../dictionary.ts";
import { Fetches } from "../fetches.ts";
import { type Blocks, whileExecuting } from "../sources/source.ts";
import { checkKind, refuseRange } from "./checks.ts";
import { distinctKeys, type FetchedRows, FetchingDictionary, rowsOf } from "./fetching.ts";
import { registerLayouts } from "./registry.ts";

/** Keeps nothing, and asks the source for each block. */
class DirectDictionary extends FetchingDictionary {
	override readonly readerName = "SourceFromQueryPipeline";
	readonly #fetches = new Fetches<FetchedRows>();
	readonly #checks = new Fetches<void>();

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

	#fetchFor(keys: readonly Column[], context: QueryContext): FetchedRows {
		const distinct = distinctKeys(keys, this.isSimple);
		return this.#fetches.get(distinct, context, `Rows of dictionary ${this.fullName}`, () => this.fetch(distinct));
	}

	find(keys: readonly Column[], context: QueryContext): Found {
		const fetched = this.#fetchFor(keys, context);
		return { places: rowsOf(fetched, keys), column: (attribute) => fetched.columns[attribute]! };
	}

	/** All rows that the source has for each key, and not only the last one. */
	override matches(names: readonly string[], keys: readonly Column[], context: QueryContext): KeyValueMatches {
		const fetched = this.#fetchFor(keys, context);
		const { index } = fetched;
		const rowsByKey: number[][] = Array.from({ length: index.size }, () => []);
		for (const [row, number] of index.find(fetched.keys, fetched.rows).entries()) rowsByKey[number]!.push(row);
		const numbers = index.find(keys, keys[0]!.size);
		const rows = Array.from(numbers, (number) => rowsByKey[number] ?? []);
		const found = Uint8Array.from(rows, ({ length }) => (length > 0 ? 1 : 0));
		this.count(found.length, names.length * found.filter((isFound) => isFound === 1).length);
		const all = Int32Array.from(rows.flat());
		return {
			columns: names.map((name) => fetched.columns[this.structure.indexOf(name)]!.gather(all)),
			found,
			origins: Uint32Array.from(rows.flatMap((list, key) => list.map(() => key))),
		};
	}

	/** Several attributes are looked up at once, but what is found counts for each. */
	protected override countLookups(names: readonly string[], found: Found, isLazy: boolean): void {
		super.countLookups(names, found, isLazy);
		this.count((1 - names.length) * found.places.length, 0);
	}

	protected override async ask(keys: readonly Column[]): Promise<Blocks> {
		return whileExecuting(this.readerName, await this.source.loadKeys(keys));
	}

	/** Asks for no rows, so that errors of the source come before those of the query. */
	override checkJoin(context: QueryContext): void {
		const none = this.structure.keyHeader.map(({ type }) => type.createColumn());
		this.#checks.get(none, context, `Source of dictionary ${this.fullName}`, async () => {
			for await (const _ of await this.ask(none));
		});
	}

	async read(): Promise<AsyncIterable<Block>> {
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
	checkKind(args);
	refuseRange(args);
	const { layout, hasLifetime } = args.config;
	if (hasLifetime) throw new DbError("BAD_ARGUMENTS", `'lifetime' parameter is redundant for the dictionary' of layout '${layout}'`);
	return new DirectDictionary(args);
});
