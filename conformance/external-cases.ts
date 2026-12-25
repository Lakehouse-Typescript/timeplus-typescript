/** Statements about external streams and tables, by the kind of server that they need. `external.ts` runs them. */

export interface ExternalCase {
	/** Topics of Kafka that have to be there, with their partitions. */
	readonly topics?: Readonly<Record<string, number>>;
	/**
	 * `{s}` stands for the name of the side that runs a statement and `{o}` for that of the other side, so that both read what the other
	 * one has written. `{to}` stands for the settings that reach the server.
	 */
	readonly statements: readonly string[];
}

const formats = ["JSONEachRow", "CSV", "TSV", "CSVWithNames", "TabSeparatedWithNamesAndTypes", "JSONCompactEachRow", "Values", "RowBinary"];
const keyTypes = ["int8", "uint16", "int32", "uint64", "float32", "float64", "bool", "string", "nullable(int64)", "nullable(string)"];
const codecs = ["none", "gzip", "snappy", "lz4", "zstd"];

/** All that `system.tables` and the statements about definitions tell. */
const definition = (name: string): string[] => [
	`SHOW CREATE ${name}`,
	`DESCRIBE ${name}`,
	`DESCRIBE table(${name}) SETTINGS describe_include_subcolumns = 1`,
	`SELECT engine, engine_full, sorting_key, total_rows, total_bytes FROM system.tables WHERE name = '${name}'`,
	`SELECT name, type, default_kind FROM system.columns WHERE table = '${name}'`,
];

const seeks = [
	"earliest",
	"latest",
	"1",
	"7",
	"-1",
	"-1h",
	"2020-01-01 00:00:00",
	"2050-01-01 00:00:00",
	"earliest,latest",
	"1,2,3",
	"x",
	"",
];
const shards = ["0", "1", "0,1", "1,0", "2", "x", "-1", " 1 "];

const kafka: Record<string, ExternalCase> = {
	settings: {
		topics: { "e{s}": 1 },
		statements: [
			"",
			"{to}",
			"{to}, topic = 'nope{s}'",
			"{to}, topic = 'e{s}', message_key = 'a'",
			"{to}, topic = 'e{s}', kafka_schema_registry_url = 'http://x'",
			"{to}, topic = 'e{s}', message_key_schema_name = 'u'",
			"{to}, topic = 'e{s}', properties = 'a'",
			"{to}, topic = 'e{s}', properties = 'a=1'",
			"{to}, topic = 'e{s}', properties = 'group.id=x'",
			"{to}, topic = 'e{s}', properties = 'message.max.bytes=1'",
			"{to}, topic = 'e{s}', properties = 'message.max.bytes=9999;linger.ms=0'",
			"{to}, topic = 'e{s}', security_protocol = 'x'",
			"{to}, topic = 'e{s}', security_protocol = 'SASL_PLAINTEXT', sasl_mechanism = 'x'",
			"{to}, topic = 'e{s}', nope = 1",
		].flatMap((settings) => [`CREATE EXTERNAL STREAM k{s} (a string)${settings && ` SETTINGS ${settings}`}`, "DROP STREAM IF EXISTS k{s}"]),
	},
	definitions: {
		topics: { "d{s}": 2 },
		statements: [
			"CREATE EXTERNAL STREAM k{s} (a int32, b string DEFAULT 'x', c int32 ALIAS a + 1, _tp_message_key string) SETTINGS {to}, topic = 'd{s}'",
			...definition("k{s}"),
			"ALTER STREAM k{s} MODIFY SETTING topic = ''",
			"ALTER STREAM k{s} MODIFY SETTING type = 'nats_jetstream'",
			"ALTER STREAM k{s} MODIFY SETTING one_message_per_row = false",
			"ALTER STREAM k{s} MODIFY SETTING properties = 'client.id=me'",
			"ALTER STREAM k{s} RESET SETTING properties",
			"ALTER STREAM k{s} MODIFY COMMENT 'c'",
			"ALTER STREAM k{s} ADD COLUMN x int",
			"SHOW CREATE k{s}",
			"TRUNCATE STREAM k{s}",
			"OPTIMIZE STREAM k{s}",
			"EXPLAIN SELECT a FROM table(k{s})",
			"EXPLAIN PIPELINE SELECT a FROM table(k{s})",
			"EXPLAIN SELECT a FROM k{s}",
			"DROP STREAM k{s}",
			"CREATE EXTERNAL STREAM k{s} SETTINGS {to}, topic = 'd{s}', data_format = 'JSONEachRow'",
			"CREATE EXTERNAL STREAM k{s} SETTINGS {to}, topic = 'd{s}'",
			"DESCRIBE k{s}",
			"DROP STREAM k{s}",
		],
	},
	places: {
		topics: { "p{s}": 2 },
		statements: [
			"CREATE EXTERNAL STREAM k{s} (a int32) SETTINGS {to}, topic = 'p{s}', data_format = 'CSV', one_message_per_row = true, sharding_expr = 'a'",
			"INSERT INTO k{s} SELECT number FROM numbers(9)",
			"SELECT a, _tp_shard, _tp_sn, _tp_append_time, _tp_time > '2025-01-01' FROM table(k{s}) ORDER BY _tp_shard, _tp_sn",
			"SELECT count(), min(_tp_sn), max(_tp_sn), _tp_shard FROM table(k{s}) GROUP BY _tp_shard ORDER BY _tp_shard",
			"SELECT count() FROM table(k{s})",
			...seeks.map((seek) => `SELECT a, _tp_shard, _tp_sn FROM table(k{s}) ORDER BY a SETTINGS seek_to = '${seek}'`),
			...shards.map((shard) => `SELECT a, _tp_shard FROM table(k{s}) ORDER BY a SETTINGS shards = '${shard}'`),
			"SELECT a, _tp_sn FROM k{s} LIMIT 3 SETTINGS seek_to = '1', shards = '1'",
			"SELECT a FROM k{s} WHERE _tp_time > earliest_ts() AND _tp_shard = 0 LIMIT 2",
			"SELECT sum(a) FROM k{s} GROUP BY _tp_shard LIMIT 1 SETTINGS seek_to = 'earliest', shards = '0'",
			"DROP STREAM k{s}",
		],
	},
	formats: {
		topics: Object.fromEntries(formats.map((_, i) => [`f${i}{s}`, 1])),
		statements: formats.flatMap((format, i) => [
			`CREATE EXTERNAL STREAM k{s} (a int32, b string, c array(int32)) SETTINGS {to}, topic = 'f${i}{s}', data_format = '${format}'`,
			"INSERT INTO k{s} VALUES (1, 'x', [1, 2])",
			// Proton reads only the first of several messages with names.
			...(format.includes("Names") ? [] : ["INSERT INTO k{s} VALUES (3, 'hé\"\\'', [])"]),
			"DROP STREAM k{s}",
			`CREATE EXTERNAL STREAM k{s} (a int32, b string, c array(int32)) SETTINGS {to}, topic = 'f${i}{o}', data_format = '${format}'`,
			"SELECT *, _tp_sn FROM table(k{s})",
			"SELECT b FROM table(k{s}) WHERE a > 1",
			"DROP STREAM k{s}",
			`CREATE EXTERNAL STREAM k{s} (raw string) SETTINGS {to}, topic = 'f${i}{s}'`,
			"SELECT hex(raw) FROM table(k{s})",
			"DROP STREAM k{s}",
		]),
	},
	keys: {
		topics: Object.fromEntries(keyTypes.map((_, i) => [`y${i}{s}`, 1])),
		statements: keyTypes.flatMap((type, i) => [
			`CREATE EXTERNAL STREAM k{s} (a int32, _tp_message_key ${type}) SETTINGS {to}, topic = 'y${i}{s}', data_format = 'JSONEachRow'`,
			// Proton spoils the second of two messages that are made at once.
			"INSERT INTO k{s} VALUES (1, '1')",
			"INSERT INTO k{s} VALUES (2, '0')",
			"INSERT INTO k{s} (a) VALUES (3)",
			"SELECT a, _tp_message_key FROM table(k{s})",
			"DROP STREAM k{s}",
			`CREATE EXTERNAL STREAM k{s} (raw string) SETTINGS {to}, topic = 'y${i}{s}'`,
			"SELECT raw, hex(_tp_message_key), _tp_message_headers FROM table(k{s})",
			"DROP STREAM k{s}",
		]),
	},
	headers: {
		topics: { "h{s}": 1 },
		statements: [
			"CREATE EXTERNAL STREAM k{s} (a int32, _tp_message_headers map(string, string)) SETTINGS {to}, topic = 'h{s}', data_format = 'CSV'",
			"INSERT INTO k{s} VALUES (1, {'x': 'y', 'k': ''}), (2, {})",
			"SELECT * FROM table(k{s})",
			"SELECT a, _tp_message_headers['x'] FROM table(k{s})",
			"DROP STREAM k{s}",
		],
	},
	compression: {
		topics: Object.fromEntries(codecs.map((codec) => [`c${codec}{s}`, 1])),
		statements: codecs.flatMap((codec) => [
			`CREATE EXTERNAL STREAM k{s} (a int32, b string) SETTINGS {to}, topic = 'c${codec}{s}', data_format = 'CSV', one_message_per_row = true, properties = 'compression.codec=${codec}'`,
			"INSERT INTO k{s} SELECT number, repeat(to_string(number), 20) FROM numbers(3000)",
			"DROP STREAM k{s}",
			`CREATE EXTERNAL STREAM k{s} (a int32, b string) SETTINGS {to}, topic = 'c${codec}{o}', data_format = 'CSV'`,
			"SELECT count(), sum(a), sum(length(b)), max(_tp_sn) FROM table(k{s})",
			"DROP STREAM k{s}",
		]),
	},
	"messages that are wrong": {
		topics: { "w{s}": 1 },
		statements: [
			"CREATE EXTERNAL STREAM r{s} (raw string) SETTINGS {to}, topic = 'w{s}', one_message_per_row = true",
			"INSERT INTO r{s} VALUES ('{\"a\":1}'), (''), ('{\"a\":\"?\"}'), ('{\"b\":1}'), ('{\"a\":5}')",
			"CREATE EXTERNAL STREAM k{s} (a int32) SETTINGS {to}, topic = 'w{s}', data_format = 'JSONEachRow'",
			"SELECT a, _tp_sn FROM table(k{s})",
			"SELECT a, _tp_sn FROM table(k{s}) SETTINGS input_format_ignore_parsing_errors = 1",
			"SELECT a, _tp_sn FROM table(k{s}) SETTINGS input_format_skip_unknown_fields = 0, seek_to = '3'",
			"DROP STREAM k{s}",
			"DROP STREAM r{s}",
		],
	},
	inputs: {
		topics: { "i{s}": 1 },
		statements: [
			...["splunk-s2s", "splunk-hec", "datadog", "elastic", "otel", "netflow", "syslog"].map(
				(type) => `CREATE INPUT k{s} SETTINGS type = '${type}', target_stream = 't', tcp_port = 5140, listen_host = '127.0.0.1'`,
			),
			"CREATE INPUT k{s}",
			"CREATE INPUT k{s} SETTINGS {to}, topic = 'i{s}'",
			"CREATE INPUT k{s} SETTINGS {to}, topic = 'i{s}' COMMENT 'c'",
			"CREATE INPUT IF NOT EXISTS k{s} SETTINGS {to}, topic = 'i{s}', target_stream = 't'",
			"SHOW CREATE k{s}",
			"SHOW CREATE INPUT k{s}",
			"DESCRIBE k{s}",
			"SELECT * EXCEPT (uuid, created) FROM system.inputs WHERE name = 'k{s}'",
			"SELECT engine, is_input, is_external FROM system.tables WHERE name = 'k{s}'",
			"SHOW INPUTS LIKE 'k{s}'",
			"INSERT INTO k{s} VALUES ('x')",
			"SELECT raw FROM table(k{s})",
			"ALTER INPUT k{s} MODIFY SETTING topic = 'x'",
			"ALTER STREAM k{s} MODIFY COMMENT 'd'",
			"DROP VIEW k{s}",
			"DROP INPUT k{s}",
			"DROP INPUT k{s}",
			"DROP INPUT IF EXISTS k{s}",
			"CREATE EXTERNAL STREAM k{s} (a string) SETTINGS {to}, topic = 'i{s}'",
			"DROP INPUT k{s}",
			"DROP STREAM k{s}",
		],
	},
	collections: {
		topics: { "n{s}": 1 },
		statements: [
			"CREATE NAMED COLLECTION c{s} AS brokers = 'nowhere', topic = 'n{s}', data_format = 'CSV'",
			"CREATE EXTERNAL STREAM k{s} (a int) SETTINGS type = 'kafka', named_collection = 'nope{s}'",
			"CREATE EXTERNAL STREAM k{s} (a int) SETTINGS {to}, named_collection = 'c{s}'",
			"SHOW CREATE k{s}",
			"INSERT INTO k{s} VALUES (1)",
			"SELECT * FROM table(k{s})",
			"ALTER STREAM k{s} MODIFY SETTING named_collection = 'nope{s}'",
			"DROP NAMED COLLECTION c{s}",
			"SELECT * FROM table(k{s})",
			"DROP STREAM IF EXISTS k{s}",
		],
	},
	views: {
		topics: { "v{s}": 1, "u{s}": 1 },
		statements: [
			"CREATE EXTERNAL STREAM k{s} (a int32) SETTINGS {to}, topic = 'v{s}', data_format = 'JSONEachRow'",
			"CREATE EXTERNAL STREAM u{s} (a int32, b int32) SETTINGS {to}, topic = 'u{s}', data_format = 'CSV', one_message_per_row = true",
			"CREATE MATERIALIZED VIEW m{s} INTO u{s} AS SELECT a, a * 2 AS b FROM k{s} SETTINGS seek_to = 'earliest'",
			"INSERT INTO k{s} VALUES (1)",
			"INSERT INTO k{s} VALUES (2)",
			"SELECT * FROM u{s} LIMIT 2 SETTINGS seek_to = 'earliest'",
			"DROP VIEW m{s}",
			"DROP STREAM u{s}",
			"DROP STREAM k{s}",
		],
	},
};

const nats: Record<string, ExternalCase> = {
	settings: {
		statements: [
			"type = 'nats_jetstream'",
			"{to}",
			"{to}, stream_name = 'EXT'",
			"{to}, subject = 'ext.{s}'",
			"{to}, subject = 'ext.{s}', stream_name = 'NOPE'",
			"{to}, subject = 'ext.{s}', stream_name = 'EXT', nope = 1",
			"{to}, subject = 'ext.{s}', stream_name = 'EXT', username = 'a'",
		].flatMap((settings) => [`CREATE EXTERNAL STREAM k{s} (a string) SETTINGS ${settings}`, "DROP STREAM IF EXISTS k{s}"]),
	},
	messages: {
		statements: [
			"CREATE EXTERNAL STREAM k{s} (a int, b string) SETTINGS {to}, stream_name = 'EXT', subject = 'ext.{s}.one', data_format = 'JSONEachRow', one_message_per_row = true",
			...definition("k{s}"),
			"INSERT INTO k{s} VALUES (1, 'x')",
			"INSERT INTO k{s} VALUES (2, 'y')",
			"INSERT INTO k{s} (a) VALUES (3)",
			"SELECT * FROM table(k{s})",
			"SELECT a, _tp_shard, _tp_message_headers FROM table(k{s}) WHERE a > 1",
			"SELECT a FROM k{s} LIMIT 3 SETTINGS seek_to = 'earliest'",
			"ALTER STREAM k{s} ADD COLUMN x int",
			"EXPLAIN SELECT a FROM table(k{s})",
			// Proton crashes if there are both a key and headers.
			"CREATE EXTERNAL STREAM h{s} (raw string, _tp_message_headers map(string, string)) SETTINGS {to}, stream_name = 'EXT', subject = 'ext.{s}.two'",
			"INSERT INTO h{s} VALUES ('r', {'x': 'y', 'k': 'v'})",
			"INSERT INTO h{s} VALUES ('q', {})",
			"SELECT raw, _tp_message_headers FROM table(h{s})",
			"CREATE EXTERNAL STREAM q{s} (raw string, _tp_message_key string) SETTINGS {to}, stream_name = 'EXT', subject = 'ext.{s}.three'",
			"INSERT INTO q{s} VALUES ('to two', 'ext.{s}.two')",
			"INSERT INTO q{s} VALUES ('to three', '')",
			"SELECT raw FROM table(q{s})",
			"SELECT raw FROM table(h{s})",
			"DROP STREAM q{s}",
			"DROP STREAM h{s}",
			"DROP STREAM k{s}",
		],
	},
};

const pulsar: Record<string, ExternalCase> = {
	settings: {
		statements: [
			"type = 'pulsar'",
			"{to}",
			"{to}, topic = ''",
			"{to}, topic = 'a/b'",
			"{to}, topic = 'nope/nope/c'",
			"{to}, topic = 'e{s}', client_cert = 'x'",
			"{to}, topic = 'e{s}', client_cert = 'x', client_key = 'y', jwt = 'z'",
			"{to}, topic = 'e{s}', nope = 1",
		].flatMap((settings) => [`CREATE EXTERNAL STREAM k{s} (a string) SETTINGS ${settings}`, "DROP STREAM IF EXISTS k{s}"]),
	},
	messages: {
		statements: [
			"CREATE EXTERNAL STREAM k{s} (a int, b string, _tp_message_key string, _tp_message_headers map(string, string)) SETTINGS {to}, topic = 'm{s}', data_format = 'JSONEachRow'",
			...definition("k{s}"),
			"INSERT INTO k{s} VALUES (1, 'x', 'k', {'h': 'v'})",
			"INSERT INTO k{s} (a) VALUES (2)",
			"SELECT * FROM table(k{s})",
			"SELECT a, _tp_shard, _tp_sn, _tp_message_key FROM table(k{s})",
			"SELECT a FROM k{s} LIMIT 2 SETTINGS seek_to = 'earliest'",
			"SELECT a FROM table(k{s}) SETTINGS seek_to = '1'",
			"ALTER STREAM k{s} MODIFY SETTING topic = 'a/b'",
			"ALTER STREAM k{s} MODIFY SETTING topic = ''",
			"DROP STREAM k{s}",
			"CREATE EXTERNAL STREAM k{s} (raw string) SETTINGS {to}, topic = 'm{o}'",
			"SELECT raw FROM table(k{s})",
			"DROP STREAM k{s}",
		],
	},
};

const files = ["csv", "csv.gz", "tsv.zst", "json", "parquet"];

const s3: Record<string, ExternalCase> = {
	files: {
		statements: files.flatMap((ending) => [
			`CREATE EXTERNAL TABLE k{s} (a int, b nullable(string)) SETTINGS {to}, read_from = '{s}/*.${ending}', write_to = '{s}/f.${ending}'`,
			"INSERT INTO k{s} VALUES (1, 'x'), (2, NULL)",
			"INSERT INTO k{s} SELECT number, 'q' FROM numbers(3)",
			"SELECT * FROM k{s} ORDER BY a, b",
			"SELECT count() FROM k{s} WHERE a > 0",
			"DROP STREAM k{s}",
			`CREATE EXTERNAL TABLE k{s} (a int, b nullable(string)) SETTINGS {to}, read_from = '{o}/*.${ending}'`,
			"SELECT a, b FROM k{s} ORDER BY a, b",
			"DROP STREAM k{s}",
		]),
	},
	definitions: {
		statements: [
			"CREATE EXTERNAL TABLE k{s} (a int) SETTINGS {to}",
			"CREATE EXTERNAL TABLE k{s} (a int, b string) PARTITION BY a % 3 SETTINGS {to}, read_from = 'p{s}/*.csv', write_to = 'p{s}/{_partition_id}.csv'",
			"SHOW CREATE k{s}",
			"DESCRIBE k{s}",
			"INSERT INTO k{s} VALUES (1, 'x'), (2, 'y'), (4, 'z')",
			"SELECT a, b, position(_file, '.csv') > 0 FROM k{s} ORDER BY a",
			"ALTER STREAM k{s} ADD COLUMN c int",
			"DROP STREAM k{s}",
		],
	},
};

const url = "CREATE EXTERNAL STREAM k{s} (a int, b string) SETTINGS {to}/{s}";

const http: Record<string, ExternalCase> = {
	requests: {
		statements: [
			...["1'", "2', data_format = 'CSV'", "3', compression_method = 'gzip'", "4?a=b%20c', http_header_X_Foo = '1', write_method = 'PUT'"],
			...["5', username = 'u', password = 'w'", "6', use_chunked_encoding = false", "7', data_format = 'Nope'"],
		].flatMap((settings) => [`${url}/${settings}`, "INSERT INTO k{s} VALUES (1, 'x'), (2, 'y')", "DROP STREAM IF EXISTS k{s}"]),
	},
	definitions: {
		statements: [
			"CREATE EXTERNAL STREAM k{s} (a int) SETTINGS type = 'http'",
			`${url}/8'`,
			"SHOW CREATE k{s}",
			"DESCRIBE k{s}",
			"SELECT * FROM table(k{s})",
			"ALTER STREAM k{s} MODIFY SETTING url = ''",
			"TRUNCATE STREAM k{s}",
			"DROP STREAM k{s}",
		],
	},
};

export const externalCases: Readonly<Record<string, Readonly<Record<string, ExternalCase>>>> = { kafka, nats, pulsar, s3, http };
