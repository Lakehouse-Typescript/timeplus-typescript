import { DbError } from "../../common/errors.ts";
import { type DataType, isDateOrDateTime, isInteger, isLowCardinality } from "../../types/index.ts";
import type { ColumnsDescription } from "../columns.ts";

/** What becomes of rows with the same key when parts are merged. */
export type MergingMode = "ordinary" | "collapsing" | "versioned_collapsing" | "replacing";

export interface MergingRules {
	readonly mode: MergingMode;
	/** 1 for rows that come, -1 for rows that go. */
	readonly sign?: string | undefined;
	/** Of rows with the same key, the one with the greatest value stays. */
	readonly version?: string | undefined;
}

export const ordinaryMerging: MergingRules = { mode: "ordinary" };

export function canBeVersion(type: DataType): boolean {
	if (isLowCardinality(type)) return canBeVersion(type.nested);
	return type.id === "float32" || type.id === "float64" || type.id === "bool" || isInteger(type) || isDateOrDateTime(type);
}

/** Throws if the columns that the rules need are not there or have a wrong type. */
export function checkMergingRules({ mode, sign, version }: MergingRules, columns: ColumnsDescription): void {
	const typeOf = (name: string, what: string): DataType => {
		const type = columns.physical.find((column) => column.name === name)?.type;
		if (type) return type;
		throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `${what} column ${name} does not exist in stream declaration.`);
	};
	const collapsing = mode === "collapsing" || mode === "versioned_collapsing";
	if (collapsing && sign) {
		const storage = mode === "collapsing" ? "CollapsingMergeTree" : "Changelog";
		const type = typeOf(sign, "Sign");
		if (type.id !== "int8") {
			const message = `Sign column (${sign}) for storage ${storage} must have type int8. Provided column of type ${type.name}.`;
			throw new DbError("BAD_TYPE_OF_FIELD", message);
		}
	}
	if ((mode === "replacing" || mode === "versioned_collapsing") && version) {
		const storage = mode === "replacing" ? "KV" : "Changelog";
		const type = typeOf(version, "Version");
		if (!canBeVersion(type)) {
			throw new DbError(
				"BAD_TYPE_OF_FIELD",
				`The column ${version} cannot be used as a version column for storage ${storage} because it is of type ${type.name} (must be of an integer type or of type date/datetime/datetime64)`,
			);
		}
	}
}
