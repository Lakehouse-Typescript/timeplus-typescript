import { DbError } from "../../common/errors.ts";
import type { DictionarySource, SourceArguments } from "./source.ts";

type SourceMaker = (args: SourceArguments) => DictionarySource | Promise<DictionarySource>;

const sources = new Map<string, SourceMaker>();

/** Makes a source known by the name that it has in `SOURCE(NAME(…))`, in lower case. */
export function registerSource(name: string, make: SourceMaker): void {
	sources.set(name, make);
}

/** Throws if there is no such source. `dictionary` is the name in the message. */
export function checkSourceExists(name: string, dictionary: string): SourceMaker {
	const make = sources.get(name);
	if (make) return make;
	throw new DbError("UNKNOWN_ELEMENT_IN_CONFIG", `${dictionary}: unknown dictionary source type: ${name}`);
}

export function makeSource(args: SourceArguments): DictionarySource | Promise<DictionarySource> {
	const { source, name } = args.config;
	return checkSourceExists(source, name)(args);
}
