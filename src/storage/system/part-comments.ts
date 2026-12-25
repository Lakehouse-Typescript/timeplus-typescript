/** Comments on the columns of `system.parts`. */
export const partComments = {
	partition: "The partition name.",
	name: "\nName of the data part. The part naming structure can be used to determine many aspects of the data, ingest, and merge patterns. The part naming format is the following:\n\n```\n<partition_id>_<minimum_block_number>_<maximum_block_number>_<level>_<data_version>\n```\n\n* Definitions:\n    - `partition_id` - identifies the partition key\n    - `minimum_block_number` - identifies the minimum block number in the part. ClickHouse always merges continuous blocks\n    - `maximum_block_number` - identifies the maximum block number in the part\n    - `level` - incremented by one with each additional merge on the part. A level of 0 indicates this is a new part that has not been merged. It is important to remember that all parts in ClickHouse are always immutable\n    - `data_version` - optional value, incremented when a part is mutated (again, mutated data is always only written to a new part, since parts are immutable)\n",
	uuid: "The UUID of data part.",
	part_type: "The data part storing format. Possible Values: Wide (a file per column) and Compact (a single file for all columns).",
	active:
		"Flag that indicates whether the data part is active. If a data part is active, it's used in a table. Otherwise, it's about to be deleted. Inactive data parts appear after merging and mutating operations.",
	marks:
		"The number of marks. To get the approximate number of rows in a data part, multiply marks by the index granularity (usually 8192) (this hint does not work for adaptive granularity).",
	rows: "The number of rows.",
	bytes_on_disk: "Total size of all the data part files in bytes.",
	data_compressed_bytes:
		"Total size of compressed data in the data part. All the auxiliary files (for example, files with marks) are not included.",
	data_uncompressed_bytes:
		"Total size of uncompressed data in the data part. All the auxiliary files (for example, files with marks) are not included.",
	marks_bytes: "The size of the file with marks.",
	secondary_indices_compressed_bytes:
		"Total size of compressed data for secondary indices in the data part. All the auxiliary files (for example, files with marks) are not included.",
	secondary_indices_uncompressed_bytes:
		"Total size of uncompressed data for secondary indices in the data part. All the auxiliary files (for example, files with marks) are not included.",
	secondary_indices_marks_bytes: "The size of the file with marks for secondary indices.",
	modification_time: "The time the directory with the data part was modified. This usually corresponds to the time of data part creation.",
	remove_time: "The time when the data part became inactive.",
	refcount:
		"The number of places where the data part is used. A value greater than 2 indicates that the data part is used in queries or merges.",
	min_date: "The minimum value of the date key in the data part.",
	max_date: "The maximum value of the date key in the data part.",
	min_time: "The minimum value of the date and time key in the data part.",
	max_time: "The maximum value of the date and time key in the data part.",
	partition_id: "ID of the partition.",
	min_block_number: "The minimum number of data parts that make up the current part after merging.",
	max_block_number: "The maximum number of data parts that make up the current part after merging.",
	level: "Depth of the merge tree. Zero means that the current part was created by insert rather than by merging other parts.",
	data_version:
		"Number that is used to determine which mutations should be applied to the data part (mutations with a version higher than data_version).",
	primary_key_bytes_in_memory: "The amount of memory (in bytes) used by primary key values.",
	primary_key_bytes_in_memory_allocated: "The amount of memory (in bytes) reserved for primary key values.",
	is_frozen: "Flag that shows that a partition data backup exists. 1, the backup exists. 0, the backup does not exist. ",
	database: "Name of the database.",
	table: "Name of the table.",
	engine: "Name of the table engine without parameters.",
	disk_name: "Name of a disk that stores the data part.",
	path: "Absolute path to the folder with data part files.",
	hash_of_all_files: "sipHash128 of compressed files.",
	hash_of_uncompressed_files: "sipHash128 of uncompressed files (files with marks, index file etc.).",
	uncompressed_hash_of_compressed_files: "sipHash128 of data in the compressed files as if they were uncompressed.",
	delete_ttl_info_min: "The minimum value of the date and time key for TTL DELETE rule.",
	delete_ttl_info_max: "The maximum value of the date and time key for TTL DELETE rule.",
	"move_ttl_info.expression": "Array of expressions. Each expression defines a TTL MOVE rule.",
	"move_ttl_info.min": "Array of date and time values. Each element describes the minimum key value for a TTL MOVE rule.",
	"move_ttl_info.max": "Array of date and time values. Each element describes the maximum key value for a TTL MOVE rule.",
	default_compression_codec: "The name of the codec used to compress this data part (in case when there is no explicit codec for columns).",
	"recompression_ttl_info.expression": "The TTL expression.",
	"recompression_ttl_info.min":
		"The minimum value of the calculated TTL expression within this part. Used to understand whether we have at least one row with expired TTL.",
	"recompression_ttl_info.max":
		"The maximum value of the calculated TTL expression within this part. Used to understand whether we have all rows with expired TTL.",
	"group_by_ttl_info.expression": "The TTL expression.",
	"group_by_ttl_info.min":
		"The minimum value of the calculated TTL expression within this part. Used to understand whether we have at least one row with expired TTL.",
	"group_by_ttl_info.max":
		"The maximum value of the calculated TTL expression within this part. Used to understand whether we have all rows with expired TTL.",
	"rows_where_ttl_info.expression": "The TTL expression.",
	"rows_where_ttl_info.min":
		"The minimum value of the calculated TTL expression within this part. Used to understand whether we have at least one row with expired TTL.",
	"rows_where_ttl_info.max":
		"The maximum value of the calculated TTL expression within this part. Used to understand whether we have all rows with expired TTL.",
	projections: "The list of projection names calculated for this part.",
	visible: "Flag which indicated whether this part is visible for SELECT queries.",
	creation_tid: "ID of transaction that has created/is trying to create this object.",
	removal_tid_lock: "Hash of removal_tid, used to lock an object for removal.",
	removal_tid: "ID of transaction that has removed/is trying to remove this object",
	creation_csn: "CSN of transaction that has created this object",
	removal_csn: "CSN of transaction that has removed this object",
	has_lightweight_delete: "The flag which indicated whether the part has lightweight delete mask.",
	last_removal_attemp_time: "The time when the last removal attempt was made.",
	removal_state: "The state of the part removal.",
};

/** Comments on the columns of `system.projection_parts`. */
export const projectionPartComments = {
	...partComments,
	name: "Name of the data part.",
	parent_name: "The name of the source (parent) data part.",
	parent_uuid: "The UUID of the source (parent) data part.",
	parent_part_type: "The source (parent) data part storing format.",
	parent_marks: "The number of marks in the source (parent) part.",
	parent_rows: "The number of rows in the source (parent) part.",
	parent_bytes_on_disk: "Total size of all the source (parent) data part files in bytes.",
	parent_data_compressed_bytes: "Total size of compressed data in the source (parent) data part.",
	parent_data_uncompressed_bytes: "Total size of uncompressed data in the source (parent) data part.",
	parent_marks_bytes: "The size of the file with marks in the source (parent) data part.",
	is_broken: "Whether projection part is broken",
	exception_code: "Exception message explaining broken state of the projection part",
	exception: "Exception code explaining broken state of the projection part",
};
