import { DbError } from "../../common/errors.ts";

/** Changes of a whole statement, made right after it was parsed. */

const later = (): never => {
	throw new DbError("NOT_IMPLEMENTED", "rewrite");
};

/** Copies the `WITH` of the first query of a union to all others (`enable_global_with_statement`). */
export function applyWithGlobal(_statement: object): void {
	later();
}

/** Puts `INTERSECT` and `EXCEPT` into unions of their own, so that one union has only modes of one kind. */
export function separateIntersectExcept(_statement: object): void {
	later();
}

/** Fills in `union_default_mode` and flattens unions. After it, all modes of a union are the same. */
export function normalizeUnions(_statement: object, _defaultMode: string): void {
	later();
}
