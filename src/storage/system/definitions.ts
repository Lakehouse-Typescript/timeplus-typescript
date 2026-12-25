/** Statements that make the tables of `system` that are not made on the fly, and the views of `INFORMATION_SCHEMA`. Made by scripts/generate-system-lists.ts. */
export const definitions: Readonly<Record<string, string>> = {
	alert_ckpt_log: `CREATE STREAM system.alert_ckpt_log
(
  \`uuid\` uuid,
  \`shard\` uint64,
  \`sn\` int64,
  \`_tp_time\` datetime64(3, 'UTC') DEFAULT now64(3, 'UTC') CODEC(DoubleDelta, ZSTD(1)),
  \`_tp_sn\` int64 CODEC(Delta(8), ZSTD(1)),
  INDEX _tp_time_index _tp_time TYPE minmax GRANULARITY 32,
  INDEX _tp_sn_index _tp_sn TYPE minmax GRANULARITY 32
)
ENGINE = Stream(1, weak_hash32((uuid, shard)))
PRIMARY KEY (uuid, shard)
ORDER BY (uuid, shard)
TTL to_datetime(_tp_time) + INTERVAL 3 MONTH
SETTINGS mode = 'versioned_kv', index_granularity = 8192`,
	introspection_state_log: `CREATE STREAM system.introspection_state_log
(
  \`node_id\` uint64,
  \`database\` low_cardinality(string),
  \`name\` string,
  \`uuid\` uuid,
  \`state_name\` low_cardinality(string),
  \`state_value\` uint64,
  \`state_string_value\` string,
  \`dimension\` string,
  \`_tp_time\` datetime64(3),
  \`_tp_sn\` int64,
  INDEX _tp_time_index _tp_time TYPE minmax GRANULARITY 32,
  INDEX _tp_sn_index _tp_sn TYPE minmax GRANULARITY 32
)
ENGINE = Stream(1, weak_hash32(node_id))
PRIMARY KEY (database, name, state_name, dimension, node_id)
ORDER BY (database, name, state_name, dimension, node_id)
TTL to_datetime(_tp_time) + INTERVAL 2 MONTH
SETTINGS mode = 'versioned_kv', logstore_codec = 'zstd', index_granularity = 8192`,
	mat_view_dlq: `CREATE STREAM system.mat_view_dlq
(
  \`node_id\` uint64,
  \`database\` low_cardinality(string),
  \`view_name\` string,
  \`uuid\` uuid,
  \`error\` string,
  \`messages.source_name\` array(low_cardinality(string)),
  \`messages.source_desc\` array(string),
  \`messages.sn_range.start\` array(uint64),
  \`messages.sn_range.end\` array(uint64),
  \`messages.raw_data\` array(array(string)),
  \`_tp_time\` datetime64(3),
  \`_tp_sn\` int64,
  INDEX _tp_time_index _tp_time TYPE minmax GRANULARITY 32,
  INDEX _tp_sn_index _tp_sn TYPE minmax GRANULARITY 32
)
ENGINE = Stream(1, weak_hash32(node_id))
PARTITION BY to_YYYYMM(_tp_time)
ORDER BY (to_hour(_tp_time), database, view_name)
TTL to_datetime(_tp_time) + INTERVAL 2 MONTH
SETTINGS logstore_codec = 'zstd', index_granularity = 8192`,
	part_log: `CREATE STREAM system.part_log
(
  \`hostname\` string,
  \`query_id\` string,
  \`event_type\` enum8('NewPart' = 1, 'MergeParts' = 2, 'DownloadPart' = 3, 'RemovePart' = 4, 'MutatePart' = 5, 'MovePart' = 6, 'MergePartsStart' = 7, 'MutatePartStart' = 8),
  \`merge_reason\` enum8('NotAMerge' = 1, 'RegularMerge' = 2, 'TTLDeleteMerge' = 3, 'TTLRecompressMerge' = 4),
  \`merge_algorithm\` enum8('Undecided' = 0, 'Vertical' = 1, 'Horizontal' = 2),
  \`event_date\` date,
  \`event_time\` datetime,
  \`event_time_microseconds\` datetime64(6),
  \`duration_ms\` uint64,
  \`database\` string,
  \`table\` string,
  \`table_uuid\` uuid,
  \`part_name\` string,
  \`partition_id\` string,
  \`partition\` string,
  \`part_type\` string,
  \`disk_name\` string,
  \`part_storage_type\` string,
  \`path_on_disk\` string,
  \`rows\` uint64,
  \`size_in_bytes\` uint64,
  \`merged_from\` array(string),
  \`bytes_uncompressed\` uint64,
  \`read_rows\` uint64,
  \`read_bytes\` uint64,
  \`peak_memory_usage\` uint64,
  \`error\` uint16,
  \`exception\` string,
  \`ProfileEvents\` map(string, uint64),
  \`name\` string ALIAS part_name,
  \`ProfileEvents.Names\` array(string) ALIAS map_keys(ProfileEvents),
  \`ProfileEvents.Values\` array(uint64) ALIAS map_values(ProfileEvents)
)
ENGINE = MergeTree
PARTITION BY to_YYYYMM(event_date)
ORDER BY (event_date, event_time)
SETTINGS index_granularity = 8192`,
	proton_err_log: `CREATE EXTERNAL STREAM system.proton_err_log
(
  \`raw\` string,
  \`_tp_time\` datetime64(3) ALIAS to_time(extract(raw, '^(\\\\d{4}\\\\.\\\\d{2}\\\\.\\\\d{2} \\\\d{2}:\\\\d{2}:\\\\d{2}\\\\.\\\\d+)')),
  \`level\` string ALIAS extract(raw, '} <(\\\\w+)>'),
  \`message\` string ALIAS extract(raw, '} <\\\\w+> (.*)')
)
ENGINE = ExternalStream
SETTINGS type = 'log', log_files = 'proton-server.err.log', log_dir = '{log_dir}', row_delimiter = '(\\\\d{4}\\\\.\\\\d{2}\\\\.\\\\d{2} \\\\d{2}:\\\\d{2}:\\\\d{2}\\\\.\\\\d+) \\\\[ \\\\d+ \\\\] \\\\{', timestamp_regex = '^(\\\\d{4}\\\\.\\\\d{2}\\\\.\\\\d{2} \\\\d{2}:\\\\d{2}:\\\\d{2}\\\\.\\\\d+)', local = true
COMMENT 'version 1'`,
	proton_log: `CREATE EXTERNAL STREAM system.proton_log
(
  \`raw\` string,
  \`_tp_time\` datetime64(3) ALIAS to_time(extract(raw, '^(\\\\d{4}\\\\.\\\\d{2}\\\\.\\\\d{2} \\\\d{2}:\\\\d{2}:\\\\d{2}\\\\.\\\\d+)')),
  \`level\` string ALIAS extract(raw, '} <(\\\\w+)>'),
  \`message\` string ALIAS extract(raw, '} <\\\\w+> (.*)')
)
ENGINE = ExternalStream
SETTINGS type = 'log', log_files = 'proton-server.log', log_dir = '{log_dir}', row_delimiter = '(\\\\d{4}\\\\.\\\\d{2}\\\\.\\\\d{2} \\\\d{2}:\\\\d{2}:\\\\d{2}\\\\.\\\\d+) \\\\[ \\\\d+ \\\\] \\\\{', timestamp_regex = '^(\\\\d{4}\\\\.\\\\d{2}\\\\.\\\\d{2} \\\\d{2}:\\\\d{2}:\\\\d{2}\\\\.\\\\d+)', local = true
COMMENT 'version 1'`,
	stream_metric_log: `CREATE STREAM system.stream_metric_log
(
  \`elapsed_ms\` int64,
  \`node_id\` uint64,
  \`database\` low_cardinality(string),
  \`name\` string,
  \`uuid\` uuid,
  \`type\` low_cardinality(fixed_string(32)),
  \`read_bytes\` uint64,
  \`read_rows\` uint64,
  \`written_bytes\` uint64,
  \`written_rows\` uint64,
  \`external_ingress\` bool,
  \`_tp_time\` datetime64(3),
  \`_tp_sn\` int64,
  INDEX _tp_time_index _tp_time TYPE minmax GRANULARITY 32,
  INDEX _tp_sn_index _tp_sn TYPE minmax GRANULARITY 32
)
ENGINE = Stream(1, rand())
PARTITION BY to_YYYYMM(_tp_time)
ORDER BY (to_hour(_tp_time), database, name)
TTL to_datetime(_tp_time) + INTERVAL 14 DAY
SETTINGS logstore_codec = 'zstd', index_granularity = 8192`,
	task_execution_state: `CREATE STREAM system.task_execution_state
(
  \`database\` string,
  \`name\` string,
  \`uuid\` uuid,
  \`version\` uint32,
  \`checkpoint\` string,
  \`last_execution_node\` uint64,
  \`last_execution_start\` datetime64(3, 'UTC'),
  \`last_execution_end\` datetime64(3, 'UTC'),
  \`last_execution_result\` string,
  \`_tp_time\` datetime64(3, 'UTC') DEFAULT now64(3, 'UTC') CODEC(DoubleDelta, ZSTD(1)),
  \`_tp_sn\` int64 CODEC(Delta(8), ZSTD(1)),
  INDEX _tp_time_index _tp_time TYPE minmax GRANULARITY 32,
  INDEX _tp_sn_index _tp_sn TYPE minmax GRANULARITY 32
)
ENGINE = Stream(1, weak_hash32((uuid, version)))
PRIMARY KEY (uuid, version)
ORDER BY (uuid, version)
TTL to_datetime(_tp_time) + INTERVAL 3 MONTH
SETTINGS mode = 'versioned_kv', index_granularity = 8192
COMMENT 'version 2'`,
	v_failed_mat_views: `CREATE VIEW system.v_failed_mat_views
(
  \`database\` low_cardinality(string),
  \`name\` string,
  \`state\` string,
  \`_tp_time\` datetime64(3)
) AS(
WITH running_mvs_in_last_5m AS
  (
    SELECT
      database, name
    FROM
      system.introspection_state_log
    WHERE
      (_tp_time > (now() - 5m)) AND starts_with(dimension, 'materialized_view') AND (state_name = 'status') AND (state_string_value = 'Executing')
    ORDER BY
      _tp_time DESC
    SETTINGS
      query_mode = 'table'
  )
SELECT
  database, name, state_string_value AS state, _tp_time
FROM
  system.introspection_state_log
WHERE
  (_tp_time > (now() - 5m)) AND starts_with(dimension, 'materialized_view') AND (state_name = 'status') AND (NOT ((database, name) IN (running_mvs_in_last_5m)))
SETTINGS
  query_mode = 'table')
COMMENT 'version 3'`,
	v_mat_view_lags: `CREATE VIEW system.v_mat_view_lags
(
  \`database\` low_cardinality(string),
  \`name\` string,
  \`processed_sn\` uint64,
  \`ckpt_sn\` uint64,
  \`end_sn\` uint64,
  \`lag\` int64,
  \`ckpt_lag\` int64,
  \`ts\` datetime64(3)
) AS(
WITH last_5m_progressing_status AS
  (
    SELECT
      database, name, state_name, dimension, state_value, _tp_time AS ts
    FROM
      system.introspection_state_log
    WHERE
      (_tp_time > (now() - 5m)) AND (state_name IN ('processed_sn', 'ckpt_sn', 'end_sn'))
    ORDER BY
      _tp_time DESC
    SETTINGS
      query_mode = 'table'
  ), latest_mv_lagging_per_source AS
  (
    SELECT
      database, name, state_name, earliest(state_value) AS state_value, earliest(ts) AS ts
    FROM
      last_5m_progressing_status
    GROUP BY
      database, name, state_name, dimension
  ), mv_lagging_aggr_per_state AS
  (
    SELECT
      database, name, state_name, sum(state_value) AS state_value, earliest(ts) AS ts
    FROM
      last_5m_progressing_status
    GROUP BY
      database, name, state_name
  ), mv_lagging_aggr_per_mv AS
  (
    SELECT
      database, name, group_array(state_name) AS state_names, group_array(state_value) AS state_values, map_from_arrays(state_names, state_values) AS states, earliest(ts) AS ts
    FROM
      mv_lagging_aggr_per_state
    GROUP BY
      database, name
  )
SELECT
  database, name, states['processed_sn'] AS processed_sn, states['ckpt_sn'] AS ckpt_sn, states['end_sn'] AS end_sn, if(end_sn != 0, end_sn - processed_sn, 0) AS lag, if((ckpt_sn != 0) AND (processed_sn != 0), processed_sn - ckpt_sn, 0) AS ckpt_lag, ts
FROM
  mv_lagging_aggr_per_mv)
COMMENT 'version 3'`,
	v_storages: `CREATE VIEW system.v_storages
(
  \`database\` low_cardinality(string),
  \`name\` string,
  \`uuid\` uuid,
  \`store_type\` string,
  \`stream_type\` string,
  \`total_bytes\` uint64
) AS(
WITH storage_sizes AS
  (
    SELECT
      database, name, uuid, dimension AS store_type, any(state_string_value) AS stream_type, sum(state_value) AS total_bytes
    FROM
      system.introspection_state_log
    WHERE
      (_tp_time > (now() - 5m)) AND (state_name = 'disk_size') AND (database != 'neutron')
    GROUP BY
      database, name, uuid, dimension
    UNION ALL
    SELECT
      database, name, uuid, 'ckpt_size' AS store_type, dimension AS stream_type, sum(state_value) AS total_bytes
    FROM
      system.introspection_state_log
    WHERE
      (_tp_time > (now() - 5m)) AND (state_name = 'checkpoint_storage_size')
    GROUP BY
      database, name, uuid, dimension
  )
SELECT
  database, name, uuid, store_type, stream_type, total_bytes
FROM
  storage_sizes
ORDER BY
  total_bytes DESC
SETTINGS
  query_mode = 'table')
COMMENT 'version 2'`,
	COLUMNS: `CREATE VIEW INFORMATION_SCHEMA.COLUMNS
(
  \`table_catalog\` string,
  \`table_schema\` string,
  \`table_name\` string,
  \`column_name\` string,
  \`ordinal_position\` uint64,
  \`column_default\` string,
  \`is_nullable\` uint8,
  \`data_type\` string,
  \`character_maximum_length\` nullable(uint64),
  \`character_octet_length\` nullable(uint64),
  \`numeric_precision\` nullable(uint64),
  \`numeric_precision_radix\` nullable(uint64),
  \`numeric_scale\` nullable(uint64),
  \`datetime_precision\` nullable(uint64),
  \`character_set_catalog\` nullable(string),
  \`character_set_schema\` nullable(string),
  \`character_set_name\` nullable(string),
  \`collation_catalog\` nullable(string),
  \`collation_schema\` nullable(string),
  \`collation_name\` nullable(string),
  \`domain_catalog\` nullable(string),
  \`domain_schema\` nullable(string),
  \`domain_name\` nullable(string),
  \`column_comment\` string,
  \`column_type\` string,
  \`TABLE_CATALOG\` string ALIAS table_catalog,
  \`TABLE_SCHEMA\` string ALIAS table_schema,
  \`TABLE_NAME\` string ALIAS table_name,
  \`COLUMN_NAME\` string ALIAS column_name,
  \`ORDINAL_POSITION\` uint64 ALIAS ordinal_position,
  \`COLUMN_DEFAULT\` string ALIAS column_default,
  \`IS_NULLABLE\` uint8 ALIAS is_nullable,
  \`DATA_TYPE\` string ALIAS data_type,
  \`CHARACTER_MAXIMUM_LENGTH\` nullable(uint64) ALIAS character_maximum_length,
  \`CHARACTER_OCTET_LENGTH\` nullable(uint64) ALIAS character_octet_length,
  \`NUMERIC_PRECISION\` nullable(uint64) ALIAS numeric_precision,
  \`NUMERIC_PRECISION_RADIX\` nullable(uint64) ALIAS numeric_precision_radix,
  \`NUMERIC_SCALE\` nullable(uint64) ALIAS numeric_scale,
  \`DATETIME_PRECISION\` nullable(uint64) ALIAS datetime_precision,
  \`CHARACTER_SET_CATALOG\` nullable(string) ALIAS character_set_catalog,
  \`CHARACTER_SET_SCHEMA\` nullable(string) ALIAS character_set_schema,
  \`CHARACTER_SET_NAME\` nullable(string) ALIAS character_set_name,
  \`COLLATION_CATALOG\` nullable(string) ALIAS collation_catalog,
  \`COLLATION_SCHEMA\` nullable(string) ALIAS collation_schema,
  \`COLLATION_NAME\` nullable(string) ALIAS collation_name,
  \`DOMAIN_CATALOG\` nullable(string) ALIAS domain_catalog,
  \`DOMAIN_SCHEMA\` nullable(string) ALIAS domain_schema,
  \`DOMAIN_NAME\` nullable(string) ALIAS domain_name,
  \`COLUMN_COMMENT\` string ALIAS column_comment,
  \`COLUMN_TYPE\` string ALIAS column_type
) AS
SELECT
  database AS table_catalog, database AS table_schema, table AS table_name, name AS column_name, position AS ordinal_position, default_expression AS column_default, type LIKE 'Nullable(%)' AS is_nullable, type AS data_type, character_octet_length AS character_maximum_length, character_octet_length, numeric_precision, numeric_precision_radix, numeric_scale, datetime_precision, NULL AS character_set_catalog, NULL AS character_set_schema, NULL AS character_set_name, NULL AS collation_catalog, NULL AS collation_schema, NULL AS collation_name, NULL AS domain_catalog, NULL AS domain_schema, NULL AS domain_name, comment AS column_comment, type AS column_type
FROM
  system.columns`,
	SCHEMATA: `CREATE VIEW INFORMATION_SCHEMA.SCHEMATA
(
  \`catalog_name\` string,
  \`schema_name\` string,
  \`schema_owner\` string,
  \`default_character_set_catalog\` nullable(string),
  \`default_character_set_schema\` nullable(string),
  \`default_character_set_name\` nullable(string),
  \`sql_path\` nullable(string),
  \`CATALOG_NAME\` string ALIAS catalog_name,
  \`SCHEMA_NAME\` string ALIAS schema_name,
  \`SCHEMA_OWNER\` string ALIAS schema_owner,
  \`DEFAULT_CHARACTER_SET_CATALOG\` nullable(string) ALIAS default_character_set_catalog,
  \`DEFAULT_CHARACTER_SET_SCHEMA\` nullable(string) ALIAS default_character_set_schema,
  \`DEFAULT_CHARACTER_SET_NAME\` nullable(string) ALIAS default_character_set_name,
  \`SQL_PATH\` nullable(string) ALIAS sql_path
) AS
SELECT
  name AS catalog_name, name AS schema_name, 'default' AS schema_owner, NULL AS default_character_set_catalog, NULL AS default_character_set_schema, NULL AS default_character_set_name, NULL AS sql_path
FROM
  system.databases`,
	TABLES: `CREATE VIEW INFORMATION_SCHEMA.TABLES
(
  \`table_catalog\` string,
  \`table_schema\` string,
  \`table_name\` string,
  \`table_type\` enum8('BASE TABLE' = 1, 'VIEW' = 2, 'FOREIGN TABLE' = 3, 'LOCAL TEMPORARY' = 4, 'SYSTEM VIEW' = 5),
  \`TABLE_CATALOG\` string ALIAS table_catalog,
  \`TABLE_SCHEMA\` string ALIAS table_schema,
  \`TABLE_NAME\` string ALIAS table_name,
  \`TABLE_TYPE\` enum8('BASE TABLE' = 1, 'VIEW' = 2, 'FOREIGN TABLE' = 3, 'LOCAL TEMPORARY' = 4, 'SYSTEM VIEW' = 5) ALIAS table_type
) AS
SELECT
  database AS table_catalog, database AS table_schema, name AS table_name, multi_if(is_temporary, 4, engine LIKE '%View', 2, engine LIKE 'System%', 5, has_own_data = 0, 3, 1) AS table_type
FROM
  system.tables`,
	VIEWS: `CREATE VIEW INFORMATION_SCHEMA.VIEWS
(
  \`table_catalog\` string,
  \`table_schema\` string,
  \`table_name\` string,
  \`view_definition\` string,
  \`check_option\` string,
  \`is_updatable\` enum8('NO' = 0, 'YES' = 1),
  \`is_insertable_into\` enum8('NO' = 0, 'YES' = 1),
  \`is_trigger_updatable\` enum8('NO' = 0, 'YES' = 1),
  \`is_trigger_deletable\` enum8('NO' = 0, 'YES' = 1),
  \`is_trigger_insertable_into\` enum8('NO' = 0, 'YES' = 1),
  \`TABLE_CATALOG\` string ALIAS table_catalog,
  \`TABLE_SCHEMA\` string ALIAS table_schema,
  \`TABLE_NAME\` string ALIAS table_name,
  \`VIEW_DEFINITION\` string ALIAS view_definition,
  \`CHECK_OPTION\` string ALIAS check_option,
  \`IS_UPDATABLE\` enum8('NO' = 0, 'YES' = 1) ALIAS is_updatable,
  \`IS_INSERTABLE_INTO\` enum8('NO' = 0, 'YES' = 1) ALIAS is_insertable_into,
  \`IS_TRIGGER_UPDATABLE\` enum8('NO' = 0, 'YES' = 1) ALIAS is_trigger_updatable,
  \`IS_TRIGGER_DELETABLE\` enum8('NO' = 0, 'YES' = 1) ALIAS is_trigger_deletable,
  \`IS_TRIGGER_INSERTABLE_INTO\` enum8('NO' = 0, 'YES' = 1) ALIAS is_trigger_insertable_into
) AS
SELECT
  database AS table_catalog, database AS table_schema, name AS table_name, as_select AS view_definition, 'NONE' AS check_option, 0 AS is_updatable, engine = 'MaterializedView' AS is_insertable_into, 0 AS is_trigger_updatable, 0 AS is_trigger_deletable, 0 AS is_trigger_insertable_into
FROM
  system.tables
WHERE
  engine LIKE '%View'`,
};
