import { DbError } from "../../common/errors.ts";
import type { JoinKind, JoinStrictness } from "../../parser/index.ts";
import type { StorageSemantic } from "../../storage/table.ts";

/** Finds out whether the rows that a streaming query reads and gives are a changelog. */

export interface StreamSemantic {
	readonly storage: StorageSemantic;
	readonly streaming: boolean;
	/** Rows are taken back with `_tp_delta = -1`. */
	readonly changelog: boolean;
}

export interface QuerySemantics {
	readonly input: StreamSemantic;
	readonly output: StreamSemantic;
	/** The left or right input has to come as a changelog. */
	readonly trackLeft: boolean;
	readonly trackRight: boolean;
}

export interface SemanticOptions {
	/** Absent if the query has only one table. */
	readonly join?: { readonly right: StreamSemantic; readonly type: JoinKind; readonly strictness: JoinStrictness } | undefined;
	readonly hasAggregates: boolean;
	/** `EMIT CHANGELOG` */
	readonly emitsChangelog: boolean;
	/** The query aggregates without windows, and so does the subquery or view that is its only input. */
	readonly readsAggregation?: boolean | undefined;
	readonly appendOnly?: boolean | undefined;
}

const keyedStorages: ReadonlySet<StorageSemantic> = new Set(["versioned_kv", "changelog_kv", "mutable"]);

/** Later rows take the place of earlier ones with the same key. */
export function isKeyedStorage(semantic: StorageSemantic): boolean {
	return keyedStorages.has(semantic);
}

/** What is known of the rows of a table. */
export function semanticOf(storage: StorageSemantic, streaming = true): StreamSemantic {
	return { storage, streaming, changelog: storage === "changelog" || storage === "changelog_kv" };
}

const append = semanticOf("append");
const changelog = semanticOf("changelog");

/** Old rows with the same key can be taken back. */
export function canTrackChanges({ storage, changelog: isChangelog }: StreamSemantic): boolean {
	return isChangelog || storage === "mutable" || storage === "versioned_kv" || storage === "changelog_kv";
}

type Tracked = Omit<QuerySemantics, "output">;

function semanticsOfJoin(
	left: StreamSemantic,
	{ right, type, strictness }: NonNullable<SemanticOptions["join"]>,
	/** The query wants a changelog; an error if that is not possible. */
	emit: "no" | "try" | "must",
): Tracked {
	const notImplemented = (message: string): never => {
		throw new DbError("NOT_IMPLEMENTED", message);
	};
	/** The left input goes through the join as it is. */
	const passLeft = (what: string): Tracked => {
		if (emit !== "no" && !left.changelog) {
			if (canTrackChanges(left)) return { input: changelog, trackLeft: true, trackRight: false };
			if (emit === "must") notImplemented(`Not implemented for emit changelog from ${what}`);
		}
		return { input: left, trackLeft: left.changelog, trackRight: false };
	};
	if (!right.streaming) {
		if (right.changelog && right.storage !== "changelog_kv") notImplemented("The filled join data doesn't support changelog processing");
		return passLeft("append stream join table result");
	}
	if (strictness === "asof" || strictness === "any" || type === "cross" || type === "comma") {
		for (const [side, semantic] of [
			["left", left],
			["right", right],
		] as const) {
			if (!semantic.changelog) continue;
			const join = `${capitalized(type)} ${capitalized(strictness)}`;
			notImplemented(`The ${side} data stream semantic of ${join} JOIN is expected to be 'Append', but got 'Changelog'`);
		}
		return passLeft("asof/any/cross join results");
	}
	const trackLeft = canTrackChanges(left);
	const trackRight = canTrackChanges(right);
	const isChangelog = left.streaming && trackLeft && trackRight;
	if (emit === "must" && !isChangelog) notImplemented("Not implemented for emit changelog from non-changelog join results");
	// Without a changelog the result is still known to have keys, so that the query around can ask for changes.
	return { input: isChangelog ? (emit === "no" ? semanticOf("mutable") : changelog) : append, trackLeft, trackRight };
}

const capitalized = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);

/** What a query reads and gives, as far as it is known without the query around it. */
export function semanticsOfQuery(left: StreamSemantic, options: SemanticOptions): QuerySemantics {
	const plain = { ...append, streaming: left.streaming };
	const found =
		left.streaming && !options.appendOnly
			? semanticsOfStream(left, options)
			: { input: plain, output: plain, trackLeft: false, trackRight: false };
	// Results that change with time are aggregated again as a changelog.
	return left.streaming && options.readsAggregation && !options.join
		? { ...found, input: { ...found.input, changelog: true }, trackLeft: true }
		: found;
}

function semanticsOfStream(left: StreamSemantic, { join, hasAggregates, emitsChangelog }: SemanticOptions): QuerySemantics {
	if (hasAggregates) {
		let found: Tracked = join ? semanticsOfJoin(left, join, "try") : { input: left, trackLeft: false, trackRight: false };
		if (canTrackChanges(found.input)) found = { ...found, input: { ...found.input, changelog: true }, trackLeft: true };
		return { ...found, output: emitsChangelog ? changelog : append };
	}
	if (join) {
		const found = semanticsOfJoin(left, join, emitsChangelog ? "must" : "no");
		return { ...found, output: found.input };
	}
	if (!emitsChangelog) return { input: left, output: left, trackLeft: false, trackRight: false };
	if (!canTrackChanges(left)) throw new DbError("NOT_IMPLEMENTED", "Not implemented for emit changelog from append stream");
	const input = { ...left, changelog: true };
	return { input, output: input, trackLeft: true, trackRight: false };
}
