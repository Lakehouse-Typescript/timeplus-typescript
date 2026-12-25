import type { CreateAlertQuery } from "../parser/ast.ts";
import { formatNode, parseStatement } from "../parser/index.ts";
import type { Stored } from "../storage/definition-store.ts";

/** An alert, apart from its name. */
export interface AlertDefinition {
	/** The statement that makes it, with the database in front of all names. */
	readonly sql: string;
}

export type Alert = Stored<AlertDefinition>;

export function definitionOf({ orReplace, ifNotExists, ...query }: CreateAlertQuery): AlertDefinition {
	return { sql: formatNode(query, { multiline: true }) };
}

export function parseAlert({ sql }: AlertDefinition): CreateAlertQuery {
	return parseStatement(sql, { maxDepth: 0 }) as CreateAlertQuery;
}
