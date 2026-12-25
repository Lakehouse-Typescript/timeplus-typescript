import type { DefinitionHistory } from "../storage/definition-history.ts";
import type { QueryContext } from "./context.ts";

/** A thing with a name and a definition that is no table. */
export interface StoredObject {
	readonly name: string;
	/** Of alerts and tasks. */
	readonly database?: string;
	/** `Function` or `Aggregate Function`, the format of a schema, the uuid of an alert or a task. */
	readonly type: string;
	/** What a function is written in, for example `JAVASCRIPT`. */
	readonly language?: string;
	/** Of a task. */
	readonly status?: number;
	/** The statements are complete, as `SHOW CREATE` has them. Files that nobody has made with a statement have no history. */
	readonly history?: DefinitionHistory;
	/** What `SHOW CREATE` tells if that is not the last statement of the history. Of a schema it is the file, which can be gone. */
	readonly statement?: string;
}

export type StoredKind = "function" | "format_schema" | "alert" | "task" | "disk";

type Lister = (context: QueryContext) => Iterable<StoredObject>;

const listers = new Map<StoredKind, Lister>();

/** Says where the things of a kind are, for `SHOW` and `SHOW CREATE`. */
export function registerStoredObjects(kind: StoredKind, list: Lister): void {
	listers.set(kind, list);
}

export function storedObjects(kind: StoredKind, context: QueryContext): StoredObject[] {
	return [...(listers.get(kind)?.(context) ?? [])];
}
