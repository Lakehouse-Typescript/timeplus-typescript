import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { fixedWidth } from "../processors/hash-table/packing.ts";
import { type DataType, removeLowCardinality, removeNullable } from "../types/index.ts";
import type { GroupLayout } from "./groups.ts";

/** What saved groups look like. The query may have more functions than that by now, whose states start empty. */
export interface SavedLayout {
	readonly functions: number;
	readonly tracking: GroupLayout["tracking"];
	/** Groups come in parts, with the times at which they were written. */
	readonly hasCold: boolean;
}

/** The first byte: which kind of table it was. */
const MEMORY = 0;
const HYBRID = 1;
const HYBRID_IN_PARTS = 2;

const isInParts = ({ cold, keyTypes }: GroupLayout): boolean => cold !== undefined && keyTypes.length > 0;

const trackings = ["none", "updates", "retractions"] as const;
const trackingNames = ["None", "Updates", "UpdatesWithRetract"];

/** The bits of the smallest key that all values together fit in, or nothing if they are too long. */
const packedInto = (bytes: number, sizes: readonly number[]): number | undefined => {
	const size = sizes.find((most) => bytes <= most);
	return size && size * 8;
};

/** What Proton calls the hash table for the keys. */
export function methodName({ keyTypes, windowTypes }: GroupLayout, hybrid: boolean): string {
	const types = [...windowTypes, ...keyTypes];
	if (types.length === 0) return "without_key";
	const hasWindow = windowTypes.length > 0;
	const name = ofKeys(types, hasWindow);
	if (hybrid) return name.replace(/low_cardinality_|nullable_/, "").replace("serialized", "key_serialized");
	return name;
}

function ofKeys(types: readonly DataType[], hasWindow: boolean): string {
	const named = (name: string): string => (hasWindow ? `time_bucket_${name}_two_level` : name);
	const plain = types.map(removeLowCardinality);
	const isNullable = plain.some((type) => type.id === "nullable");
	const isLow = types.some((type) => type.id === "low_cardinality");
	const values = plain.map(removeNullable);
	const widths = values.map((type) => fixedWidth(type.createColumn()));
	const total = widths.every((width) => width > 0) ? widths.reduce((sum, width) => sum + width, 0) : undefined;
	const [first] = values;
	const low = isLow ? "low_cardinality_" : "";
	if (isNullable && !isLow) {
		const bits = total && (packedInto(total + 2, [16]) ?? packedInto(total + 4, [32]));
		return named(bits ? `nullable_keys${bits}` : "serialized");
	}
	if (isNullable && (hasWindow || types.length > 1)) return named("serialized");
	if (types.length === 1) {
		if (first!.id === "string") return named(`${low}key_string`);
		if (first!.id === "fixed_string") return named(`${low}key_fixed_string`);
		if (total) return named(`${low}${total > 8 ? "keys" : "key"}${total * 8}`);
	}
	const bits = total && packedInto(total, isLow ? [16, 32] : [2, 4, 8, 16, 32]);
	return named(bits ? `${low}keys${bits}` : "serialized");
}

/** Proton makes larger tables of these when there are many groups, and before it compares two tables that are not of the same kind. */
const withTwoLevels = (name: string): string =>
	/^(time_bucket_|without_key$)|^(low_cardinality_)?keys?(8|16)$/.test(name) ? name : `${name}_two_level`;

const failed = (text: string): DbError => new DbError("RECOVER_CHECKPOINT_FAILED", text);

export function saveLayout(output: ByteWriter, layout: GroupLayout, hybrid: boolean): void {
	output.u8(isInParts(layout) ? HYBRID_IN_PARTS : hybrid ? HYBRID : MEMORY);
	output.string(methodName(layout, hybrid));
	output.u8(trackings.indexOf(layout.tracking));
	output.u8(layout.counts ? 1 : 0);
	output.varUInt(layout.functions.length);
}

/** Reads what {@link saveLayout} has written. Fails if a query with this layout cannot go on with such groups. */
export function loadLayout(input: ByteReader, layout: GroupLayout, hybrid: boolean): SavedLayout {
	const kind = input.u8();
	const wasHybrid = kind !== MEMORY;
	const savedMethod = input.string();
	const tracking = input.u8();
	const counts = input.u8() === 1;
	const functions = input.varUInt();
	const method = methodName(layout, hybrid);
	const ownTracking = trackings.indexOf(layout.tracking);
	if (wasHybrid !== hybrid || (!hybrid && savedMethod !== method)) {
		throw failed(
			`Failed to recover aggregation checkpoint. Aggregated data variant type is not compatible, checkpointed=${savedMethod}, current=${withTwoLevels(method)}`,
		);
	}
	if (hybrid ? counts !== layout.counts : tracking !== ownTracking) {
		throw failed(
			`Failed to recover aggregation checkpoint. Expanded data type is not the same, checkpointed=${trackingNames[tracking]}, current=${trackingNames[ownTracking]}`,
		);
	}
	const current = layout.functions.length;
	if (functions > current) {
		throw failed(
			`Failed to recover aggregation checkpoint. Number of aggregation functions are not compatible, checkpointed=${functions}, current=${current}`,
		);
	}
	if (hybrid) {
		if (savedMethod !== method) {
			const saved = savedMethod.replace(/_/g, " ");
			throw failed(`Failed to recover hybrid aggregated state: expected ${method} state, but got ${saved} state`);
		}
		if (tracking > ownTracking)
			throw failed("Failed to recover hybrid aggregated state: expected none of updates state, but got updates state");
	}
	return { functions, tracking: trackings[tracking]!, hasCold: kind === HYBRID_IN_PARTS };
}
