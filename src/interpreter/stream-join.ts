import { DbError } from "../common/errors.ts";
import type { JoinKind, JoinStrictness } from "../processors/descriptions.ts";
import type { StorageSemantic, StreamFacts } from "../storage/table.ts";
import type { TableJoin } from "./table-join.ts";

/** Checks whether rows can be joined while they come in, given what the rows of both sides mean. */

/** Names in messages. */
const semanticNames: Record<StorageSemantic, string> = {
	append: "Append",
	changelog: "Changelog",
	changelog_kv: "ChangelogKV",
	versioned_kv: "VersionedKV",
	mutable: "NativeKV",
};

/** The kinds of joins by strictness, for a left side that only grows and for one with keys. */
const kindsOfAppend: Partial<Record<JoinStrictness, readonly JoinKind[]>> = {
	all: ["left", "inner"],
	asof: ["left", "inner"],
	any: ["left", "inner", "full"],
	anti: ["left"],
};
const kindsOfKeyed: typeof kindsOfAppend = { all: ["inner", "left", "full"], any: ["inner", "full"], anti: ["left"] };

function isSupported(from: StorageSemantic, kind: JoinKind, strictness: JoinStrictness, to: StorageSemantic): boolean {
	const kinds = from === "append" ? kindsOfAppend : kindsOfKeyed;
	if (!kinds[strictness]?.includes(kind)) return false;
	// Rows that are taken back need another side that can take back its rows as well.
	if (strictness === "all") return from === "append" || to !== "append";
	const isChangelog = (semantic: StorageSemantic): boolean => semantic === "changelog" || semantic === "changelog_kv";
	return !isChangelog(from) && !isChangelog(to);
}

export function checkStreamJoin(join: TableJoin, from: StreamFacts, to: StreamFacts): void {
	const refuse = (message: string): never => {
		throw new DbError("NOT_IMPLEMENTED", message);
	};
	if (join.clauses.length > 1) refuse("Stream to Stream join only supports only one disjunct join clause");
	if (join.clauses.some(({ leftCondition, rightCondition }) => leftCondition || rightCondition)) {
		refuse("Streaming join doesn't support predicates in JOIN ON clause. Use WHERE predicate instead");
	}
	const { kind } = join;
	const strictness = join.strictness === "latest" ? "any" : join.strictness;
	if (!isSupported(from.storage, kind, strictness, to.storage)) {
		const [before, after] = [semanticNames[from.storage], semanticNames[to.storage]];
		refuse(`'${before}' ${kind.toUpperCase()} ${strictness.toUpperCase()} JOIN '${after}' is not supported`);
	}
	if (!join.isRange) return;
	if (strictness !== "all") refuse(`Stream ${strictness[0]!.toUpperCase()}${strictness.slice(1)} join doesn't support range join`);
	if (from.storage !== "append" || to.storage !== "append") {
		refuse("Only inner/left range join is supported and the left and right stream must be append-only streams in range join");
	}
}
