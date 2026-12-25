/** Joins of streams with the answers of a real Proton 3.0.33. */
export interface JoinCase {
	readonly name: string;
	readonly create: readonly string[];
	/** Statements that run while all queries go on. `flush` moves the rows of both streams to their parts. */
	readonly steps: readonly string[];
	/** For joins that depend on the clock: how many milliseconds without a new row are the end. */
	readonly quiet?: number;
	/** The rows of each query in their order, or its error. */
	readonly queries: Readonly<Record<string, string>>;
}

export const joinCases: readonly JoinCase[] = [
	{
		name: "two streams that only grow",
		create: ["create stream a (id int32, k int32, t string)", "create stream b (id int32, k int32, t string)"],
		steps: [
			"insert into a (id, k, t) values (1, 1, 'a1'), (2, 2, 'a2')",
			"insert into b (id, k, t) values (1, 1, 'b1'), (2, 1, 'b2')",
			"insert into a (id, k, t) values (3, 1, 'a3'), (4, 3, 'a4')",
			"insert into b (id, k, t) values (3, 2, 'b3'), (4, 1, 'b4')",
			"insert into a (id, k, t) values (5, 1, 'a5')",
		],
		queries: {
			"select a.id, a.k, a.t, b.id, b.k, b.t from a join b on a.k = b.k":
				"1 1 a1 1 1 b1, 1 1 a1 2 1 b2, 3 1 a3 1 1 b1, 3 1 a3 2 1 b2, 2 2 a2 3 2 b3, 1 1 a1 4 1 b4, 3 1 a3 4 1 b4, 5 1 a5 1 1 b1, 5 1 a5 2 1 b2, 5 1 a5 4 1 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a left join b on a.k = b.k":
				"1 1 a1 0 0 '', 2 2 a2 0 0 '', 1 1 a1 1 1 b1, 1 1 a1 2 1 b2, 3 1 a3 1 1 b1, 3 1 a3 2 1 b2, 4 3 a4 0 0 '', 2 2 a2 3 2 b3, 1 1 a1 4 1 b4, 3 1 a3 4 1 b4, 5 1 a5 1 1 b1, 5 1 a5 2 1 b2, 5 1 a5 4 1 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a left join b on a.k = b.k settings default_hash_join='hybrid'":
				"1 1 a1 0 0 '', 2 2 a2 0 0 '', 1 1 a1 1 1 b1, 1 1 a1 2 1 b2, 3 1 a3 1 1 b1, 3 1 a3 2 1 b2, 4 3 a4 0 0 '', 2 2 a2 3 2 b3, 1 1 a1 4 1 b4, 3 1 a3 4 1 b4, 5 1 a5 1 1 b1, 5 1 a5 2 1 b2, 5 1 a5 4 1 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t, _tp_delta from a left join b on a.k = b.k emit changelog":
				"Not implemented for emit changelog from non-changelog join results. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a latest join b on a.k = b.k": "3 1 a3 2 1 b2, 5 1 a5 4 1 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a left latest join b on a.k = b.k":
				"1 1 a1 0 0 '', 2 2 a2 0 0 '', 3 1 a3 2 1 b2, 4 3 a4 0 0 '', 5 1 a5 4 1 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a full latest join b on a.k = b.k":
				"1 1 a1 0 0 '', 2 2 a2 0 0 '', 1 1 a1 1 1 b1, 1 1 a1 2 1 b2, 3 1 a3 2 1 b2, 4 3 a4 0 0 '', 2 2 a2 3 2 b3, 3 1 a3 4 1 b4, 5 1 a5 4 1 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t, _tp_delta from a full latest join b on a.k = b.k emit changelog":
				"Not implemented for emit changelog from asof/any/cross join results. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a left anti join b on a.k = b.k": "1 1 a1 0 1 '', 2 2 a2 0 2 '', 4 3 a4 0 3 ''",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a asof join b on a.k = b.k and a.id >= b.id": "3 1 a3 2 1 b2, 5 1 a5 4 1 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a left asof join b on a.k = b.k and a.id < b.id settings keep_versions=1":
				"1 1 a1 0 0 '', 2 2 a2 0 0 '', 3 1 a3 0 0 '', 4 3 a4 0 0 '', 5 1 a5 0 0 ''",
			"select id, k, a.t, b.t from a left join b using (k)":
				"1 1 a1 '', 2 2 a2 '', 1 1 a1 b1, 1 1 a1 b2, 3 1 a3 b1, 3 1 a3 b2, 4 3 a4 '', 2 2 a2 b3, 1 1 a1 b4, 3 1 a3 b4, 5 1 a5 b1, 5 1 a5 b2, 5 1 a5 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a full join b on a.k = b.k":
				"'Append' FULL ALL JOIN 'Append' is not supported. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a semi join b on a.k = b.k":
				"'Append' LEFT SEMI JOIN 'Append' is not supported. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a join b on a.k = b.k or a.id = b.id":
				"Stream to Stream join only supports only one disjunct join clause. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a join b on a.k = b.k and a.id > 3":
				"Streaming join doesn't support predicates in JOIN ON clause. Use WHERE predicate instead. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a cross join b settings join_algorithm='hash'":
				"Can't execute any of specified join algorithms (HASH) for this strictness/kind and right storage type. If it is direct join, make sure there is an existing primary index or secondary index which can service the direct lookup for the join column. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a join b on a.k = b.k settings join_algorithm='full_sorting_merge'":
				"Can't execute any of specified join algorithms (FULL_SORTING_MERGE) for this strictness/kind and right storage type. If it is direct join, make sure there is an existing primary index or secondary index which can service the direct lookup for the join column. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from table(a) as a join b on a.k = b.k":
				"Table to stream join is currently not supported. Use Stream to table join instead. (NOT_IMPLEMENTED)",
		},
	},
	{
		name: "changelogs on both sides",
		create: [
			"create stream a (id int32, k int32, t string) settings mode='changelog'",
			"create stream b (id int32, k int32, t string) settings mode='changelog'",
		],
		steps: [
			"insert into a (id, k, t, _tp_delta) values (1, 1, 'a1', 1), (2, 2, 'a2', 1)",
			"insert into b (id, k, t, _tp_delta) values (1, 1, 'b1', 1), (2, 1, 'b2', 1)",
			"insert into b (id, k, t, _tp_delta) values (1, 1, 'b1', -1)",
			"insert into a (id, k, t, _tp_delta) values (3, 1, 'a3', 1)",
			"insert into a (id, k, t, _tp_delta) values (1, 1, 'a1', -1)",
			"insert into b (id, k, t, _tp_delta) values (3, 2, 'b3', 1), (4, 1, 'b4', 1)",
			"insert into b (id, k, t, _tp_delta) values (3, 2, 'b3', -1)",
			"insert into b (id, k, t, _tp_delta) values (5, 2, 'b5', 1)",
		],
		queries: {
			"select a.id, a.k, a.t, b.id, b.k, b.t from a join b on a.k = b.k":
				"1 1 a1 1 1 b1, 1 1 a1 2 1 b2, 3 1 a3 2 1 b2, 2 2 a2 3 2 b3, 3 1 a3 4 1 b4, 2 2 a2 5 2 b5",
			"select a.id, a.k, a.t, b.id, b.k, b.t, _tp_delta from a join b on a.k = b.k emit changelog":
				"1 1 a1 1 1 b1 1, 1 1 a1 2 1 b2 1, 1 1 a1 1 1 b1 -1, 3 1 a3 2 1 b2 1, 1 1 a1 2 1 b2 -1, 2 2 a2 3 2 b3 1, 3 1 a3 4 1 b4 1, 2 2 a2 3 2 b3 -1, 2 2 a2 5 2 b5 1",
			"select a.id, a.k, a.t, b.id, b.k, b.t, _tp_delta from a left join b on a.k = b.k emit changelog":
				"1 1 a1 0 0 '' 1, 2 2 a2 0 0 '' 1, 1 1 a1 0 0 '' -1, 1 1 a1 1 1 b1 1, 1 1 a1 2 1 b2 1, 1 1 a1 1 1 b1 -1, 3 1 a3 2 1 b2 1, 1 1 a1 2 1 b2 -1, 2 2 a2 0 0 '' -1, 2 2 a2 3 2 b3 1, 3 1 a3 4 1 b4 1, 2 2 a2 3 2 b3 -1, 2 2 a2 5 2 b5 1",
			"select a.id, a.k, a.t, b.id, b.k, b.t, _tp_delta from a full join b on a.k = b.k emit changelog":
				"1 1 a1 0 0 '' 1, 2 2 a2 0 0 '' 1, 1 1 a1 0 0 '' -1, 1 1 a1 1 1 b1 1, 1 1 a1 2 1 b2 1, 1 1 a1 1 1 b1 -1, 3 1 a3 2 1 b2 1, 1 1 a1 2 1 b2 -1, 2 2 a2 0 0 '' -1, 2 2 a2 3 2 b3 1, 3 1 a3 4 1 b4 1, 2 2 a2 3 2 b3 -1, 2 2 a2 5 2 b5 1",
			"select id, k, a.t, b.t, _tp_delta from a full join b using (k) emit changelog":
				"1 1 a1 '' 1, 2 2 a2 '' 1, 1 1 a1 '' -1, 1 1 a1 b1 1, 1 1 a1 b2 1, 1 1 a1 b1 -1, 3 1 a3 b2 1, 1 1 a1 b2 -1, 2 2 a2 '' -1, 2 2 a2 b3 1, 3 1 a3 b4 1, 2 2 a2 b3 -1, 2 2 a2 b5 1",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a latest join b on a.k = b.k":
				"The left data stream semantic of Inner Any JOIN is expected to be 'Append', but got 'Changelog'. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a asof join b on a.k = b.k and a.id >= b.id":
				"The left data stream semantic of Inner Asof JOIN is expected to be 'Append', but got 'Changelog'. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a join b on a.k = b.k and date_diff_within(1s, a._tp_time, b._tp_time)":
				"Only inner/left range join is supported and the left and right stream must be append-only streams in range join. (NOT_IMPLEMENTED)",
		},
	},
	{
		name: "a stream with the newest rows of another one",
		create: [
			"create stream a (id int32, k int32, t string)",
			"create stream b (id int32, k int32, t string) primary key id settings mode='versioned_kv'",
		],
		steps: [
			"insert into b (id, k, t) values (1, 1, 'b1'), (2, 1, 'b2')",
			"insert into a (id, k, t) values (1, 1, 'a1'), (2, 2, 'a2')",
			"insert into b (id, k, t) values (1, 2, 'b3')",
			"insert into a (id, k, t) values (3, 1, 'a3'), (4, 2, 'a4')",
			"insert into b (id, k, t) values (1, 2, 'b4')",
			"insert into a (id, k, t) values (1, 2, 'a5')",
		],
		queries: {
			"select a.id, a.k, a.t, b.id, b.k, b.t from a join b on a.k = b.k":
				"1 1 a1 1 1 b1, 1 1 a1 2 1 b2, 3 1 a3 2 1 b2, 4 2 a4 1 2 b3, 1 2 a5 1 2 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a left join b on a.id = b.id":
				"1 1 a1 1 1 b1, 2 2 a2 2 1 b2, 3 1 a3 0 0 '', 4 2 a4 0 0 '', 1 2 a5 1 2 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a left latest join b on a.id = b.id":
				"1 1 a1 1 1 b1, 2 2 a2 2 1 b2, 3 1 a3 0 0 '', 4 2 a4 0 0 '', 1 2 a5 1 2 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a left anti join b on a.id = b.id": "3 1 a3 3 0 '', 4 2 a4 4 0 ''",
			"select a.id, a.k, a.t, b.id, b.k, b.t, _tp_delta from a left join b on a.k = b.k emit changelog":
				"Not implemented for emit changelog from non-changelog join results. (NOT_IMPLEMENTED)",
			"select a.id, a.k, a.t, b.id, b.k, b.t from a full join b on a.k = b.k":
				"'Append' FULL ALL JOIN 'VersionedKV' is not supported. (NOT_IMPLEMENTED)",
		},
	},
	{
		name: "newest rows on both sides",
		create: [
			"create stream a (id int32, k int32, t string) primary key id settings mode='versioned_kv'",
			"create stream b (id int32, k int32, t string) primary key id settings mode='versioned_kv'",
		],
		steps: [
			"insert into a (id, k, t) values (1, 1, 'a1'), (2, 2, 'a2')",
			"insert into b (id, k, t) values (1, 1, 'b1'), (2, 1, 'b2')",
			"insert into a (id, k, t) values (1, 2, 'a3')",
			"insert into b (id, k, t) values (2, 2, 'b3')",
			"insert into b (id, k, t) values (3, 2, 'b4')",
		],
		queries: {
			"select a.id, a.k, a.t, b.id, b.k, b.t from a join b on a.k = b.k":
				"1 1 a1 1 1 b1, 1 1 a1 2 1 b2, 2 2 a2 2 2 b3, 1 2 a3 2 2 b3, 2 2 a2 3 2 b4, 1 2 a3 3 2 b4",
			"select a.id, a.k, a.t, b.id, b.k, b.t, _tp_delta from a join b on a.k = b.k emit changelog":
				"1 1 a1 1 1 b1 1, 1 1 a1 2 1 b2 1, 1 1 a1 1 1 b1 -1, 1 1 a1 2 1 b2 -1, 2 2 a2 2 2 b3 1, 1 2 a3 2 2 b3 1, 2 2 a2 3 2 b4 1, 1 2 a3 3 2 b4 1",
			"select a.id, a.k, a.t, b.id, b.k, b.t, _tp_delta from a left join b on a.k = b.k emit changelog":
				"1 1 a1 0 0 '' 1, 2 2 a2 0 0 '' 1, 1 1 a1 0 0 '' -1, 1 1 a1 1 1 b1 1, 1 1 a1 2 1 b2 1, 1 1 a1 1 1 b1 -1, 1 1 a1 2 1 b2 -1, 1 2 a3 0 0 '' 1, 2 2 a2 0 0 '' -1, 1 2 a3 0 0 '' -1, 2 2 a2 2 2 b3 1, 1 2 a3 2 2 b3 1, 2 2 a2 3 2 b4 1, 1 2 a3 3 2 b4 1",
			"select a.id, a.k, a.t, b.id, b.k, b.t, _tp_delta from a full join b on a.id = b.id emit changelog":
				"1 1 a1 0 0 '' 1, 2 2 a2 0 0 '' 1, 1 1 a1 0 0 '' -1, 2 2 a2 0 0 '' -1, 1 1 a1 1 1 b1 1, 2 2 a2 2 1 b2 1, 1 1 a1 1 1 b1 -1, 1 2 a3 1 1 b1 1, 2 2 a2 2 1 b2 -1, 2 2 a2 2 2 b3 1, 0 0 '' 3 2 b4 1",
			"select a.k, count(), max(b.t) from a join b on a.k = b.k group by a.k emit on update": "1 2 b2, 1 0 '', 2 2 b3, 2 4 b4",
		},
	},
	{
		name: "times within a range",
		create: [
			"create stream a (k int32, t string, at datetime64(3, 'UTC'))",
			"create stream b (k int32, t string, at datetime64(3, 'UTC'))",
		],
		steps: [
			"insert into a (k, t, at) values (1, 'a1', '2024-01-01 00:00:10'), (2, 'a2', '2024-01-01 00:00:11')",
			"insert into b (k, t, at) values (1, 'b1', '2024-01-01 00:00:08'), (1, 'b2', '2024-01-01 00:00:12.500'), (2, 'b3', '2024-01-01 00:00:12')",
			"insert into a (k, t, at) values (1, 'a3', '2024-01-01 00:00:14'), (1, 'a4', '2024-01-01 00:00:30')",
			"insert into b (k, t, at) values (1, 'b4', '2024-01-01 00:00:31')",
			"insert into a (k, t, at) values (1, 'a5', '2024-01-01 00:00:09')",
			"insert into b (k, t, at) values (1, 'b5', '2024-01-01 00:00:29.999')",
		],
		queries: {
			"select a.k, a.t, b.t from a join b on a.k = b.k and date_diff_within(2s, a.at, b.at)": "1 a1 b1, 2 a2 b3, 1 a3 b2, 1 a4 b4, 1 a4 b5",
			"select a.k, a.t, b.k, b.t from a left join b on a.k = b.k and date_diff_within(2s, a.at, b.at)":
				"1 a1 1 '', 2 a2 2 '', 1 a1 1 b1, 2 a2 2 b3, 1 a3 1 b2, 1 a4 1 '', 1 a4 1 b4, 1 a4 1 b5",
			"select a.k, a.t, b.t from a join b on a.k = b.k and date_diff('second', a.at, b.at) between -1 and 3":
				"1 a1 b1, 2 a2 b3, 1 a3 b2, 1 a4 b4, 1 a4 b5",
			"select a.k, a.t, b.t from a full join b on a.k = b.k and date_diff_within(2s, a.at, b.at)":
				"'Append' FULL ALL JOIN 'Append' is not supported. (NOT_IMPLEMENTED)",
			"select a.k, a.t, b.t from a latest join b on a.k = b.k and date_diff_within(2s, a.at, b.at)":
				"Stream Any join doesn't support range join. (NOT_IMPLEMENTED)",
		},
	},
	{
		name: "rows that wait for the other side",
		create: [
			"create stream a (k int32, t string, at datetime64(3, 'UTC'))",
			"create stream b (k int32, t string, at datetime64(3, 'UTC'))",
		],
		steps: [
			"insert into a (k, t, at) values (1, 'a1', '2024-01-01 00:00:10'), (2, 'a2', '2024-01-01 00:00:11')",
			"insert into b (k, t, at) values (1, 'b1', '2024-01-01 00:00:08'), (1, 'b2', '2024-01-01 00:00:12.500'), (2, 'b3', '2024-01-01 00:00:12')",
			"insert into a (k, t, at) values (1, 'a3', '2024-01-01 00:00:14'), (1, 'a4', '2024-01-01 00:00:30')",
			"insert into b (k, t, at) values (1, 'b4', '2024-01-01 00:00:31')",
			"insert into a (k, t, at) values (1, 'a5', '2024-01-01 00:00:09')",
			"insert into b (k, t, at) values (1, 'b5', '2024-01-01 00:00:29.999')",
		],
		quiet: 800,
		queries: {
			"select a.k, a.t, b.t from a join b on a.k = b.k and lag_behind(1s, a.at, b.at)":
				"1 a1 b1, 1 a1 b2, 2 a2 b3, 1 a1 b4, 1 a1 b5, 1 a3 b1, 1 a3 b2, 1 a3 b4, 1 a3 b5, 1 a4 b1, 1 a4 b2, 1 a4 b4, 1 a4 b5, 1 a5 b1, 1 a5 b2, 1 a5 b4, 1 a5 b5",
			"select a.k, a.t, b.t from a left latest join b on a.k = b.k and lag_behind(1s, a.at, b.at)":
				"1 a1 '', 2 a2 '', 1 a3 b5, 1 a4 b5, 1 a5 b5",
			"select a.k, a.t, b.t from a join b on a.k = b.k and lag_behind(1s, a.at, b.t)":
				"The join alignement key type must be consistent datetime or datetime64, but got left=at(datetime64(3, 'UTC')) right=b.t(string). (UNSUPPORTED)",
		},
	},
	{
		name: "all rows of the other stream",
		create: ["create stream a (id int32, k int32, t string)", "create stream b (id int32, k int32, t string)"],
		steps: [
			"insert into b (id, k, t) values (1, 1, 'b1'), (2, 1, 'b2')",
			"flush",
			"insert into a (id, k, t) values (1, 1, 'a1'), (2, 2, 'a2')",
			"insert into b (id, k, t) values (3, 1, 'b3')",
			"flush",
			"insert into a (id, k, t) values (3, 1, 'a3')",
		],
		queries: {
			"select a.id, a.k, a.t, b.id, b.k, b.t from a cross join b":
				"1 1 a1 1 1 b1, 1 1 a1 2 1 b2, 2 2 a2 1 1 b1, 2 2 a2 2 1 b2, 3 1 a3 1 1 b1, 3 1 a3 2 1 b2, 3 1 a3 3 1 b3",
			"select a.t, b.t from a, b settings enable_direct_cross_join_cache=0, max_joined_block_size_rows=1":
				"a1 b1, a1 b2, a2 b1, a2 b2, a3 b1, a3 b2, a3 b3",
			"select a.t from a cross join b": "a1, a1, a2, a2, a3, a3, a3",
			"select a.t, count() from a cross join b group by a.t emit on update": "a1 2, a2 2, a3 3",
		},
	},
	{
		name: "a stream and a table",
		create: [
			"create stream a (id int32, k int32, t string)",
			"create stream b (id int32, k int32, t string)",
			"insert into b (id, k, t) values (1, 1, 'b1'), (2, 2, 'b2'), (3, 1, 'b3'), (4, 1, 'b4'), (5, 1, 'b5'), (6, 1, 'b6'), (7, 1, 'b7'), (8, 1, 'b8'), (9, 1, 'b9'), (10, 1, 'b10')",
			"flush",
		],
		steps: ["insert into a (id, k, t) values (4, 1, 'a1'), (2, 2, 'a2'), (3, 3, 'a3')"],
		queries: {
			"select a.k, a.t, b.t from a left join table(b) as b on a.k = b.k":
				"1 a1 b1, 1 a1 b10, 1 a1 b3, 1 a1 b4, 1 a1 b5, 1 a1 b6, 1 a1 b7, 1 a1 b8, 1 a1 b9, 2 a2 b2, 3 a3 ''",
			"select a.k, a.t, b.t from a left join table(b) as b on a.k = b.k settings default_hash_join='hybrid'":
				"1 a1 b1, 1 a1 b3, 1 a1 b4, 1 a1 b5, 1 a1 b6, 1 a1 b7, 1 a1 b8, 1 a1 b9, 1 a1 b10, 2 a2 b2, 3 a3 ''",
			"select a.k, a.t, b.t from a any join table(b) as b on a.k = b.k settings default_hash_join='hybrid'": "1 a1 b10, 2 a2 b2",
			"select a.k, a.t, b.t from a any join table(b) as b on a.k = b.k": "1 a1 b1, 2 a2 b2",
			"select a.k, a.t, b.t from a asof join table(b) as b on a.k = b.k and a.id > b.id settings default_hash_join='hybrid'": "",
			"select a.k, a.t, b.t from a left anti join table(b) as b on a.k = b.k settings default_hash_join='hybrid'": "3 a3 ''",
			"select a.k, a.t, b.t from a full join table(b) as b on a.k = b.k settings default_hash_join='hybrid'":
				"'Append' FULL ALL JOIN 'Append' is not supported. (NOT_IMPLEMENTED)",
			"select a.k, a.t, b.t from a latest join table(b) as b on a.k = b.k":
				"LATEST JOINs are only supported in streaming joins. (UNSUPPORTED)",
			"select a.k, a.t, b.t from a join table(b) as b on a.k = b.k and date_diff_within(1s, a._tp_time, b._tp_time)":
				"Range join is not supported in table or stream to table join. (NOT_IMPLEMENTED)",
		},
	},
	{
		name: "old rows",
		create: [
			"create stream a (id int32, k int32, t string)",
			"create stream b (id int32, k int32, t string)",
			"insert into a (id, k, t, _tp_time) values (1, 1, 'a1', '2024-01-01 00:00:00'), (2, 2, 'a2', '2024-01-02 00:00:00')",
			"insert into b (id, k, t, _tp_time) values (1, 1, 'b1', '2024-01-01 00:00:00'), (2, 2, 'b2', '2024-01-02 00:00:00'), (3, 1, 'b3', '2024-01-02 00:00:00')",
			"flush",
		],
		steps: ["insert into a (id, k, t) values (3, 1, 'a3')"],
		queries: {
			"select a.k, a.t, b.t from a join b on a.k = b.k where a._tp_time > earliest_ts() and b._tp_time > earliest_ts()":
				"1 a1 b1, 2 a2 b2, 1 a1 b3, 1 a3 b1, 1 a3 b3",
			"select a.k, a.t, b.t from a join b on a.k = b.k where a._tp_time > earliest_ts() and b._tp_time >= '2024-01-02 00:00:00'":
				"2 a2 b2, 1 a1 b3, 1 a3 b3",
			"select a.k, a.t, b.t from a left join b on a.k = b.k where a._tp_time > earliest_ts()": "1 a1 '', 2 a2 '', 1 a3 ''",
			"select a.k, a.t, b.t from a left latest join b on a.k = b.k settings seek_to='earliest'": "1 a1 b3, 2 a2 b2, 1 a3 b3",
			"select a.k, a.t, b.t from a join b on a.k = b.k where b._tp_time > earliest_ts()": "1 a3 b1, 1 a3 b3",
		},
	},
	{
		name: "functions that give something else each time",
		create: [
			"create stream a (id int32, k int32, t string) primary key id settings mode='versioned_kv'",
			"create stream b (id int32, k int32, t string) primary key id settings mode='versioned_kv'",
		],
		steps: [],
		queries: {
			"select a.k, r from (select k, rand() as r, now64(4) as n from a) as a join b on a.k = b.k":
				"The joined left subquery with changelog data stream does not support non-deterministic functions in the SELECT clause. Please remove or replace the following non-deterministic functions: `rand()`. (UNSUPPORTED)",
			"select a.k, n from (select k, count() as c, now64(4) as n from a group by k emit changelog) as a join b on a.k = b.k":
				"The joined left subquery with changelog data stream does not support non-deterministic functions in the SELECT clause. Please remove or replace the following non-deterministic functions: `now64(4)`. (UNSUPPORTED)",
			"select a.k, b.r, n from a join (select k, rand() as r, now64(4) as n from b) as b on a.k = b.k":
				"The joined right subquery with changelog data stream does not support non-deterministic functions in the SELECT clause. Please remove or replace the following non-deterministic functions: `rand()`, `now64(4)`. (UNSUPPORTED)",
		},
	},
];
