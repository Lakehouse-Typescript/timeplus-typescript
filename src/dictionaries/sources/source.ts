import type { Column } from "../../columns/index.ts";
import type { Block, Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Engine, QueryContext } from "../../interpreter/context.ts";
import { backgroundContext } from "../../storage/background-context.ts";
import type { DictionaryConfig } from "../definition.ts";
import type { DictionaryStructure } from "../structure.ts";

export type Blocks = AsyncIterable<Block>;

/** Where the rows of a dictionary come from. Blocks have the columns of {@link DictionaryStructure.sourceHeader}. */
export abstract class DictionarySource {
	/** As `system.dictionaries` shows it. */
	abstract readonly description: string;

	abstract loadAll(): Blocks;

	/** Rows that are new since the last call; all of them at first. */
	loadUpdated(): Blocks {
		throw this.#cannot("loadUpdatedAll");
	}

	/** Rows with the given keys, which are the columns of the key. The columns of the range are not among those that come back. */
	loadKeys(_keys: readonly Column[]): Blocks {
		throw this.#cannot("loadKeys");
	}

	get canLoadKeys(): boolean {
		return false;
	}

	get hasUpdateField(): boolean {
		return false;
	}

	/** A source for the next version of the dictionary, which goes on from here. */
	clone(): DictionarySource {
		return this;
	}

	/** Whether there may be something new since the rows were loaded. */
	isModified(): boolean | Promise<boolean> {
		return true;
	}

	#cannot(method: string): DbError {
		return new DbError("NOT_IMPLEMENTED", `Method ${method} is not supported for ${this.description}`);
	}
}

export interface SourceArguments {
	readonly config: DictionaryConfig;
	readonly structure: DictionaryStructure;
	readonly engine: Engine;
}

/** A new context for a query of the source, with the settings of the dictionary. */
export function sourceContext({ config, engine }: SourceArguments): QueryContext {
	const context = backgroundContext(engine);
	for (const [name, value] of config.sourceSettings) context.settings.set(name, value);
	return context;
}

/** What a source gives when it is asked for single keys. */
export function keyedHeader({ keyHeader, attributes }: DictionaryStructure): Header {
	return [...keyHeader, ...attributes.map(({ name, type }) => ({ name, type }))];
}

export function refuseExpressions({ hasExpressions }: DictionaryStructure, source: string): void {
	if (!hasExpressions) return;
	throw new DbError("LOGICAL_ERROR", `Dictionary source of type \`${source}\` does not support attribute expressions`);
}
