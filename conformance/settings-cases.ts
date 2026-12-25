/** Statements for `settings.ts`: `settings | statement`, the settings as in the address of a request. */

export interface CaseGroup {
	readonly name: string;
	readonly cases: string;
}

export const groups: readonly CaseGroup[] = [
	// Limits for the columns of a plan, formats, and values that settings do not take.
	{
		name: "expressions",
		cases: `
max_temporary_columns=2 | select a+1, b*2 from (select number as a, number+5 as b from numbers(3))
max_temporary_columns=1 | select 1
max_temporary_columns=2 | select number, number+1 from numbers(2)
max_temporary_columns=3 | select number, number+1 from numbers(2)
max_temporary_columns=2 | select array_map(x -> x + number, [1,2]) from numbers(2)
max_temporary_columns=4 | select sum(number + 1), number % 2 as k from numbers(20) group by k order by k
max_temporary_columns=3 | select number from numbers(20) where number % 3 = 1 order by number desc limit 2
max_temporary_columns=3 | select array_join([1,2,3]) as x, x + number from numbers(2)
max_temporary_columns=1 | select if(number = 1, to_string(number), 'x') from numbers(2)
max_temporary_columns=2 | select to_type_name(number) from numbers(2)
max_temporary_non_const_columns=1 | select number, number+1, number+2 from numbers(2)
max_temporary_non_const_columns=2 | select number, number+1, number+2 from numbers(2)
max_temporary_non_const_columns=3 | select number, number+1, number+2 from numbers(2)
max_temporary_non_const_columns=1 | select 1, 2, 3
max_temporary_non_const_columns=1 | select 1, 2, 3, number from numbers(2)
max_temporary_non_const_columns=1 | select if(number = 1, to_string(number), 'x') from numbers(2)
max_temporary_non_const_columns=2 | select if(number = 1, to_string(number), 'x') from numbers(2)
max_temporary_non_const_columns=1 | select array_join([1,2,3]) as x, x + number from numbers(2)
max_temporary_non_const_columns=1 | select sum(number + 1), number % 2 as k from numbers(20) group by k order by k
max_temporary_non_const_columns=2 | select sum(number + 1), number % 2 as k from numbers(20) group by k order by k
max_temporary_non_const_columns=1 | select array_map(x -> x + number, [1,2]) from numbers(2)
max_temporary_non_const_columns=1 | select a.number, b.number from numbers(2) as a join numbers(3) as b on a.number = b.number
max_temporary_columns=1 | select a.number, b.number from numbers(2) as a join numbers(3) as b on a.number = b.number
max_temporary_columns=2 | explain actions=1 select number, number+1 from numbers(2)
max_temporary_columns=2 | select number, sum(number) over (order by number) from numbers(3)
max_rows_to_transfer=2 | select number from numbers(5) where number global in (select number from numbers(4))
max_parallel_replicas=3&parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replica_offset=1 | select number from numbers(10) where number > 0
max_parallel_replicas=3&parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replica_offset=1&parallel_replicas_custom_key_filter_type=range | select number from numbers(10) where number > 0
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replica_offset=1&parallel_replicas_custom_key_filter_type=range | select number from numbers(10)
parallel_replicas_custom_key=n+&parallel_replicas_count=3&parallel_replica_offset=1 | select number from numbers(10)
| drop database if exists settings_x
| create database settings_x engine=Replicated('a','b','c')
| drop database if exists settings_x
| create database settings_x engine=MaterializedPostgreSQL('127.0.0.1:1','a','b','c')
| watch settings_x
enable_json_type=0 | desc file('nothere.json', 'JSONAsObject')
enable_json_type=0 | select cast('{"a":1}' as json)
output_format_markdown_escape_special_characters=1 | select 'a|b_c*d#e' as x format Markdown
input_format_ipv4_default_on_conversion_error=1 | select to_ipv4('nope'), cast('x' as ipv4)
input_format_ipv6_default_on_conversion_error=1 | select to_ipv6('nope'), cast('x' as ipv6)
allow_experimental_projection_optimization=1&force_optimize_projection=1 | select 1
memory_tracker_fault_probability=1 | select 1
sleep_after_receiving_query_ms=10 | select 1
workload=nothing | select 1
temporary_files_codec=nothing | select 1
default_snapshot_cache_expire_sec=1 | select 1
describe_extend_object_types=1 | desc (select 1)
describe_extend_object_types=1 | desc numbers(1)
use_index=nothing | select * from numbers(2)
target_nodes=1;2 | select * from numbers(2)
wait_changes_become_visible_after_commit_mode=nothing | select 1
wait_changes_become_visible_after_commit_mode=wait | begin transaction
throw_on_unsupported_query_inside_transaction=0 | begin transaction
timeout_overflow_mode_leaf=nothing | select 1
transfer_overflow_mode=nothing | select 1
log_queries_min_type=nothing | select 1
parallel_replicas_custom_key_filter_type=nothing | select 1
format_capn_proto_enum_comparising_mode=nothing | select 1
output_format_msgpack_uuid_representation=nothing | select 1
input_format_hive_text_fields_delimiter=ab | select 1
input_format_hive_text_fields_delimiter= | select 1
calculate_text_stack_trace=0 | select throw_if(1)
calculate_text_stack_trace=1 | select throw_if(1)
log_comment=hello | select 1
prefer_global_in_and_join=1 | explain syntax select number from numbers(3) where number in (select number from numbers(2))
prefer_global_in_and_join=1 | explain syntax select a.number from numbers(3) as a join numbers(3) as b on a.number=b.number
optimize_functions_to_subcolumns=1 | explain syntax select length(x) from (select [1] as x)
optimize_duplicate_order_by_and_distinct=1 | explain syntax select distinct * from (select distinct number from numbers(3) order by number) order by number
`,
	},
	// Reading from the shards of `remote`: what is sent to them, which are left out, and how many bytes may go over the net.
	{
		name: "shards",
		cases: `
| create temporary stream x
| select dummy, _shard_num from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy global in (select number from numbers(4)) order by _shard_num
max_rows_to_transfer=1 | select dummy, _shard_num from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy global in (select number from numbers(5)) order by _shard_num
max_bytes_to_transfer=10 | select dummy, _shard_num from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy global in (select number from numbers(5)) order by _shard_num
max_rows_to_transfer=1&transfer_overflow_mode=break | select dummy, _shard_num from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy global in (select number from numbers(5)) order by _shard_num
max_rows_to_transfer=1&transfer_overflow_mode=break&max_block_size=2 | select dummy, _shard_num from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy + 3 global in (select number from numbers(5)) order by _shard_num
| select dummy, _shard_num from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy global not in (select number + 1 from numbers(4)) order by _shard_num
| select dummy, b.number from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') as a global join (select number from numbers(4)) as b on a.dummy = b.number
max_rows_to_transfer=1 | select dummy, b.number from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') as a global join (select number from numbers(4)) as b on a.dummy = b.number
max_rows_to_transfer=1 | select dummy, b.number from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') as a join (select number from numbers(4)) as b on a.dummy = b.number
max_rows_to_transfer=1&prefer_global_in_and_join=1 | select dummy, b.number from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') as a join (select number from numbers(4)) as b on a.dummy = b.number
max_rows_to_transfer=1&prefer_global_in_and_join=1 | select dummy, _shard_num from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy in (select number from numbers(5)) order by _shard_num
| select (select max(number) from numbers(3)) as m, dummy from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+')
| select dummy global in (select number from numbers(4)) as x, count() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') group by x
| explain select dummy global in (select number from numbers(4)) as x, count() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') group by x
| explain select dummy, b.number from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') as a global join (select number from numbers(4)) as b on a.dummy = b.number
| select name from remote('127.0.0.1', system.databases, 'proton', 'proton@t+') where name global in (select name from system.databases where name = 'system')
| select dummy from remote('127.0.0.1', system.one, 'proton', 'proton@t+') where dummy global in numbers(3)
| select dummy from remote('127.0.0.1', system.one, 'proton', 'proton@t+') where dummy global in (1,0)
| select dummy from remote('127.0.0.1', system.one, 'proton', 'proton@t+') where dummy global in system.one
| select dummy, dummy+1 as y from remote('127.0.0.1', system.one, 'proton', 'proton@t+') where (dummy, y) global in (select number, number + 1 from numbers(3)) and dummy global in (select 0)
max_network_bytes=10 | select * from remote('127.0.0.1', system.one, 'proton', 'proton@t+')
max_network_bytes=10 | select * from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+')
max_network_bytes=100000 | select * from remote('127.0.0.1', system.one, 'proton', 'proton@t+')
optimize_skip_unused_shards=1&force_optimize_skip_unused_shards=1 | select * from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy)
optimize_skip_unused_shards=1&force_optimize_skip_unused_shards=1 | select * from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+')
optimize_skip_unused_shards=1&force_optimize_skip_unused_shards=2 | select * from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+')
optimize_skip_unused_shards=1&force_optimize_skip_unused_shards=2 | select * from remote('127.0.0.1', system.one, 'proton', 'proton@t+')
force_optimize_skip_unused_shards=2 | select * from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+')
optimize_skip_unused_shards=1&force_optimize_skip_unused_shards=2 | select * from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy) where dummy = 0
optimize_skip_unused_shards=1 | select *, shard_num(), shard_count(), _shard_num from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy) where dummy = 1
optimize_skip_unused_shards=1 | select *, shard_num(), shard_count(), _shard_num from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy) where dummy = 0
optimize_skip_unused_shards=1 | select *, shard_num() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy) where dummy in (0, 1) order by 2
optimize_skip_unused_shards=1 | select *, shard_num() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy) where dummy in (0, 2) order by 2
optimize_skip_unused_shards=1 | select count() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy) where dummy = 0
optimize_skip_unused_shards=1 | select count() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy) where dummy = 0 and dummy = 1
optimize_skip_unused_shards=1&optimize_skip_unused_shards_limit=1&force_optimize_skip_unused_shards=1 | select count() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy) where dummy in (0, 2)
optimize_skip_unused_shards=1&force_optimize_skip_unused_shards=1 | select count() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', rand()) where dummy in (0, 2)
optimize_skip_unused_shards=1&force_optimize_skip_unused_shards=1&allow_nondeterministic_optimize_skip_unused_shards=1 | select count() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy+rand()) where dummy in (0, 2)
optimize_skip_unused_shards=1&force_optimize_skip_unused_shards=1 | select count() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', intDiv(dummy,2)) where dummy > 2
| insert into function remote('127.0.0.1', default.settings_nope, 'proton', 'proton@t+') (n) values (1)
max_rows_to_read_leaf=5 | select count() from remote('127.0.0.1', system.numbers, 'proton', 'proton@t+') where number < 12 limit 20
| explain actions=1 select *, shard_num() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') order by 2
| select *, shard_num() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') order by 2
| select *, shard_num() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') order by 2 desc
| select *, _shard_num from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') order by 2 desc
optimize_skip_unused_shards=1 | select dummy from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+', dummy) where dummy = 0 and dummy = 1
| select *, shard_num() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy in (0, 1) order by 2
| select *, shard_num() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy < 1 order by 2
| select *, shard_num() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy < 1 order by shard_num()
| explain actions=1 select *, shard_num() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+') where dummy < 1 order by 2
max_network_bytes=2 | select count() from remote('127.0.0.1,127.0.0.2', system.one, 'proton', 'proton@t+')
| select name from remote('127.0.0.1', system.settings, 'proton', 'proton@t+') where name = 'max_threads' and changed
| select name, value from remote('127.0.0.1', system.settings, 'proton', 'proton@t+') where changed and name not like 'max_execution%' order by name
max_concurrent_queries_for_user=7&max_memory_usage_for_user=100000000&optimize_skip_unused_shards=1&optimize_skip_unused_shards_nesting=2 | select name, value from remote('127.0.0.1', system.settings, 'proton', 'proton@t+') where changed and name not like 'max_execution%' order by name
force_optimize_skip_unused_shards=1&force_optimize_skip_unused_shards_nesting=1&optimize_skip_unused_shards=1&optimize_skip_unused_shards_nesting=1 | select name, value from remote('127.0.0.1', system.settings, 'proton', 'proton@t+') where changed and name not like 'max_execution%' order by name
output_format_markdown_escape_special_characters=0 | select 'a|b_c*d#e' as x format Markdown
| drop stream if exists settings_m
| create stream settings_m (a int, s string) engine=MergeTree order by a
| insert into settings_m (a,s) select number, repeat('x', 1000) from numbers(20000)
| alter stream settings_m add projection p1 (select s, sum(a) group by s)
preferred_max_column_in_block_size_bytes=100000&preferred_block_size_bytes=0 | select max(block_size()) from settings_m where not ignore(s)
preferred_max_column_in_block_size_bytes=0&preferred_block_size_bytes=0 | select max(block_size()) from settings_m where not ignore(s)
preferred_max_column_in_block_size_bytes=100000 | select max(block_size()) from settings_m where not ignore(s)
| select max(block_size()) from settings_m where not ignore(s)
| alter stream settings_m modify setting max_concurrent_queries=1, min_marks_to_honor_max_concurrent_queries=1
| drop stream settings_m
| select count() from remote('127.0.0.{1,2}', 'system', 'numbers', 'proton', 'proton@t+') where number in (select number from remote('127.0.0.{1,2}', view(select number from numbers(3)), 'proton', 'proton@t+')) limit 5
| select * from remote('127.0.0.{1,2}', view(select number from numbers(5)), 'proton', 'proton@t+') as t where number in (select number from remote('127.0.0.{1,2}', view(select number from numbers(3)), 'proton', 'proton@t+')) order by number
prefer_global_in_and_join=1 | select * from remote('127.0.0.{1,2}', view(select number from numbers(5)), 'proton', 'proton@t+') as t where number in (select number from remote('127.0.0.{1,2}', view(select number from numbers(3)), 'proton', 'proton@t+')) order by number
distributed_product_mode=deny | select dummy from remote('127.0.0.{1,2}', 'system', 'one', 'proton', 'proton@t+') as t where dummy in (select dummy from remote('127.0.0.{1,2}', 'system', 'one', 'proton', 'proton@t+')) order by dummy
distributed_product_mode=deny&prefer_global_in_and_join=1 | select dummy from remote('127.0.0.{1,2}', 'system', 'one', 'proton', 'proton@t+') as t where dummy in (select dummy from remote('127.0.0.{1,2}', 'system', 'one', 'proton', 'proton@t+')) order by dummy
max_rows_to_transfer=1 | select dummy from remote('127.0.0.{1,2}', 'system', 'one', 'proton', 'proton@t+') as t where dummy global in (select number from numbers(5)) order by dummy
max_rows_to_transfer=1&transfer_overflow_mode=break | select dummy from remote('127.0.0.{1,2}', 'system', 'one', 'proton', 'proton@t+') as t where dummy global in (select number from numbers(5)) order by dummy
max_bytes_to_transfer=10 | select dummy from remote('127.0.0.{1,2}', 'system', 'one', 'proton', 'proton@t+') as t global join (select number from numbers(5)) as b on t.dummy=b.number
max_distributed_depth=1 | select * from remote('127.0.0.1', view(select * from remote('127.0.0.1', view(select 1), 'proton', 'proton@t+')), 'proton', 'proton@t+')
max_distributed_depth=1 | select * from remote('127.0.0.1', view(select * from remote('127.0.0.1', view(select * from remote('127.0.0.1', view(select 1), 'proton', 'proton@t+')), 'proton', 'proton@t+')), 'proton', 'proton@t+')
`,
	},
	// A part of the rows for each of several readers, and filters that come with the settings.
	{
		name: "replicas",
		cases: `
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replica_offset=1 | select number from numbers(5)
parallel_replicas_custom_key=n&parallel_replicas_count=3&parallel_replica_offset=1 | select number from numbers(5)
parallel_replicas_custom_key=n%2B&parallel_replicas_count=3&parallel_replica_offset=1 | select number from numbers(5)
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replicas_custom_key_filter_type=range | select number from numbers(5)
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replicas_custom_key_filter_type=range | select count() from numbers(5)
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=1 | select count() from numbers(5)
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=2 | select number from numbers(5)
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=1 | explain actions=1 select number from numbers(5) where number > 1
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=2 | explain actions=1 select number from numbers(5) where number > 1
parallel_replicas_custom_key=to_uint8(number)&parallel_replicas_count=3&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=0 | select number from numbers(300) order by number desc limit 2
parallel_replicas_custom_key=to_uint8(number)&parallel_replicas_count=3&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=1 | select min(number), max(number), count() from numbers(300)
parallel_replicas_custom_key=to_uint16(number)&parallel_replicas_count=4&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=1 | select min(number), max(number), count() from numbers(100000)
parallel_replicas_custom_key=to_uint32(number)&parallel_replicas_count=4000000&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=1 | select min(number), max(number), count() from numbers(100000)
parallel_replicas_custom_key=to_string(number)&parallel_replicas_count=4&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=1 | select min(number), max(number), count() from numbers(100000)
parallel_replicas_custom_key=to_int64(number)&parallel_replicas_count=4&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=0 | select min(number), max(number), count() from numbers(100000)
parallel_replicas_custom_key=(to_uint8(number),to_uint8(number))&parallel_replicas_count=4&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=0 | select min(number), max(number), count() from numbers(100000)
parallel_replicas_custom_key=1&parallel_replicas_count=4&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=0 | select min(number), max(number), count() from numbers(100000)
parallel_replicas_custom_key=1&parallel_replicas_count=4&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=1 | select min(number), max(number), count() from numbers(100000)
parallel_replicas_custom_key=number&parallel_replicas_count=1&parallel_replica_offset=1 | select number from numbers(5)
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replica_offset=1&parallel_replicas_custom_key_filter_type=range | select a.number from numbers(5) as a join numbers(3) as b on a.number = b.number
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replica_offset=1&parallel_replicas_custom_key_filter_type=range | select number from (select number from numbers(5))
parallel_replicas_custom_key=dummy&parallel_replicas_count=3&parallel_replica_offset=1&parallel_replicas_custom_key_filter_type=range | select 1
parallel_replicas_custom_key=dummy&parallel_replicas_count=3&parallel_replica_offset=0&parallel_replicas_custom_key_filter_type=range | select 1
parallel_replicas_custom_key=dummy&parallel_replicas_count=3&parallel_replica_offset=0&parallel_replicas_custom_key_filter_type=nope | select 1
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replica_offset=0&parallel_replicas_custom_key_filter_type=range&additional_table_filters={'system.numbers':'number > 3'} | explain actions=1 select number from system.numbers limit 3
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replica_offset=0&parallel_replicas_custom_key_filter_type=range&additional_table_filters={'system.numbers':'number > 3'} | select number from system.numbers limit 3
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replica_offset=0&parallel_replicas_custom_key_filter_type=range | select 1, x from (select 2 as x union all select 3) order by x
parallel_replicas_custom_key=k&parallel_replicas_count=3&parallel_replica_offset=1&parallel_replicas_custom_key_filter_type=range | with t as (select number as k from numbers(4)) select * from t
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=0 | explain select count() from numbers(5)
parallel_replicas_custom_key=number&parallel_replicas_count=3&parallel_replicas_custom_key_filter_type=range&parallel_replica_offset=0 | explain select number from numbers(5) limit 2
additional_table_filters={'system.numbers':'number > 3'} | select number from system.numbers limit 3
additional_table_filters={'numbers':'number > 3'} | select number from system.numbers limit 3
additional_table_filters={'system.one':'dummy > 3'} | select * from system.one
additional_table_filters={'system.one':'dummy >'} | select * from system.one
additional_table_filters={'system.one':'dummy > 3 as x'} | select * from system.one
additional_table_filters={'system.one':'dummi > 3'} | select dummy + 1 from system.one
additional_table_filters={'system.one':'dummi > dummo'} | select * from system.one
| create stream settings_q (n int, m int) engine=MergeTree order by nope
`,
	},
	// Databases, projections and types that a setting allows, and the size of blocks.
	{
		name: "tables",
		cases: `
| drop database if exists settings_x
allow_experimental_database_replicated=1 | create database settings_x engine=Replicated('a','b','c')
| drop database if exists settings_x
| create database settings_x engine=Ordinary
| drop database if exists settings_x
allow_deprecated_database_ordinary=1 | create database settings_x engine=Ordinary
| drop database if exists settings_x
| create database settings_x engine=Lazy(1)
| drop database if exists settings_x
| create database settings_x engine=Nope
| drop database if exists settings_x
| attach database settings_x engine=Ordinary
| drop database if exists settings_x
| create database if not exists default engine=Replicated('a','b','c')
| begin transaction
| commit
| rollback
| set transaction snapshot 1
| drop stream if exists settings_p
| create stream settings_p (a int, b int, j json, projection p1 (select b, sum(a) group by b)) engine=MergeTree order by a
| create stream settings_p (a int, b int, projection p1 (select b, sum(a) group by b)) engine=MergeTree order by a
| insert into settings_p (a,b) select number, number%3 from numbers(10)
force_optimize_projection=1 | select b, sum(a) from settings_p group by b order by b
force_optimize_projection=1 | select a from settings_p order by a
force_optimize_projection=1&allow_experimental_projection_optimization=1 | select a from settings_p order by a
force_optimize_projection=1&allow_experimental_projection_optimization=1 | select b, sum(a) from settings_p group by b order by b
allow_experimental_projection_optimization=1 | explain select b, sum(a) from settings_p group by b order by b
force_optimize_projection=1&allow_experimental_projection_optimization=1 | select count() from settings_p
force_optimize_projection=1&allow_experimental_projection_optimization=1 | select a from (select a from settings_p) order by a
checksum_on_read=0 | select count() from settings_p
| drop stream settings_p
| drop stream if exists settings_s
| create stream settings_s (a int, j json)
describe_extend_object_types=1 | desc settings_s
| drop stream settings_s
| create database settings_db
| create stream settings_db.t (a int) engine=MergeTree order by a
| detach stream settings_db.t permanently
| drop database settings_db
force_remove_data_recursively_on_drop=1 | drop database settings_db
| show databases like 'a0b%'
max_memory_usage_for_user=1000000 | select 1
max_distributed_depth=1 | select * from remote('127.0.0.1', view(select * from remote('127.0.0.1', 'system', 'one', 'proton', 'proton@t+')), 'proton', 'proton@t+')
`,
	},
];
