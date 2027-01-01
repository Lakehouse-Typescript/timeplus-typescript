# Operation

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[The data folder](#the-data-folder) · [Backup](#backup) · [After a crash](#after-a-crash) · [A full disk](#a-full-disk) · [Updates](#updates) · [Logs](#logs) · [System tables](#system-tables) · [Metrics](#metrics) · [Memory and limits](#memory-and-limits) · [Users](#users)

Use this guide to manage server data, logs and resource limits. Start with the
[server guide](server.md) to configure and launch a server.

## The data folder

All data is in one folder: `path` in the configuration, `./proton-data` if you
leave it out.

| In it | |
|---|---|
| `nativelog` | The log of each stream: its rows in the order in which they came |
| `store` | The rows of streams and tables, sorted by their keys |
| `metadata` | What streams, tables and views there are |
| `checkpoint` | How far materialized views have got, and what they have counted |
| `access` | Users, roles, quotas and policies that were made with SQL |
| `python` | Packages for functions in Python |
| `user_files`, `user_scripts` | Files and programs that queries may use |
| `tmp` | What running queries put on the disk |
| `query_states_spilled` | What queries over streams with hybrid tables put on the disk |

One server works on a folder at a time; a second one says so and ends. The
configuration with its users, certificates, and disks in S3 are outside of the
folder.

`SIGTERM` or Ctrl+C stops the server. Clients whose queries are about to end get
their answers, for 5 seconds at most (`shutdown_wait_unfinished`). Then it saves
the state of the views, so that they go on from the same row.

## Backup

A copy of the whole folder is a backup. The simplest way is to stop the server:

```sh
kill $(cat server.pid)        # with --pid-file=server.pid at the start
while [ -e server.pid ]; do sleep 1; done
rsync -a proton-data/ /backup/monday/
```

A server that has to stay up only needs a pause. The first `rsync` copies while
it works, the second what has changed since then. That takes a fraction of a
second for a small folder, and clients just wait for so long.

```sh
rsync -a proton-data/ /backup/monday/       # exit code 24, "files vanished", is fine here
kill -STOP $(cat server.pid)
rsync -a --delete --modify-window=-1 proton-data/ /backup/monday/
kill -CONT $(cat server.pid)
```

The copy is complete when the second `rsync` ends with 0. The pause is what
makes it one: all files have to be from the same moment.

To restore, put the copy where `path` points and start the server. The user that
runs the server has to own the files. The copy also starts next to the original,
with other ports and its own `path`. After a copy with a pause, the server starts
as it does [after a crash](#after-a-crash).

### A single stream

As a file, which any server can read, Proton too:

```sh
npx timeplus client -q "SELECT * FROM table(orders) FORMAT Native" > orders.native
npx timeplus client -q "INSERT INTO orders FORMAT Native" < orders.native
```

`SHOW CREATE orders` gives the statement that makes the stream. The rows keep
their `_tp_time`.

Tables with `ENGINE = MergeTree` can be frozen while they are used. The snapshot
uses hard links so it shares the existing data blocks.

```sql ignore
ALTER STREAM visits FREEZE WITH NAME 'monday'
```

The parts are then in `shadow/monday`. To bring one back, copy its folder into
`detached` in the folder of the table, which `data_paths` in `system.tables`
names, and attach it:

```sql ignore
ALTER STREAM visits ATTACH PART 'all_1_1_0'
```

## After a crash

After restart, each acknowledged insert into a stream or table appears once.
An insert interrupted before acknowledgement may also have reached storage.
Check the stored rows before retrying it.

Materialized views go on from their last checkpoint, and write the rows after it
into their target again. `query_state_checkpoint.interval` in the configuration
says how many seconds lie between two of them. For a single native stream
source, [replay protection](sql.md#materialized-views) can suppress repeated
output blocks in the internal target's stored history.

## A full disk

Queries continue while the disk is full. Inserts return error 1001,
`Failed to ingest data`, and leave the stored rows unchanged. The log retains
previously acknowledged rows until space is available to move them into
`store`. Until then, `table(orders)` shows the rows already in `store`.

`DROP STREAM` works on a full disk and gives the space back at once. Then
everything goes on by itself: inserts, waiting rows, and views.

What takes the space, and how much is left:

```sql ignore
SELECT database, name, store_type, format_readable_size(total_bytes) AS size
FROM system.v_storages ORDER BY total_bytes DESC;

SELECT name, format_readable_size(free_space) AS free FROM system.disks;
```

Old rows of a stream go by themselves with a TTL:

```sql
CREATE STREAM orders (id int32, item string);
ALTER STREAM orders MODIFY TTL to_datetime(_tp_time) + INTERVAL 30 DAY;
```

The log of a stream has files of 2 GB and keeps the newest 2 GB, so it can take 4
GB. On a small disk, let it have less in the configuration, here 64 MB for a file
and 256 MB in all:

```yaml
data:
  datastore:
    log:
      segment_size: 67108864
      min_size_to_keep: 268435456
```

The rows stay in `store`, where all queries find them, also live ones that begin
in the past.

## Updates

1. Stop the server.
2. Copy the data folder.
3. Install the new version. `npx timeplus --version` tells which one is there.
4. Start the server.

With the copy you can go back to the version before.

## Logs

```yaml
logger:
  level: information
  log: /var/log/proton-server/server.log
  errorlog: /var/log/proton-server/server.err.log
  size: 100M
  count: 5
```

A file that has reached its `size` is compressed and gets a number, and `count`
of these are kept. `SYSTEM SET LOG LEVEL 'debug'` changes the level until the
next start. The server also reads its configuration and the file with the users
again when they change.

Without a configuration they are in `var/log/proton-server` in the folder of the
data. Queries can read them too:

```sql ignore
SELECT _tp_time, level, message FROM table(system.proton_err_log)
WHERE _tp_time > now() - INTERVAL 1 HOUR
ORDER BY _tp_time DESC LIMIT 10
```

## System tables

| Table | |
|---|---|
| `system.processes` | Queries that run now, also those of views, with their user and time |
| `system.v_failed_mat_views` | Views that have an error at the moment |
| `system.v_mat_view_lags` | How far each view is behind its stream, in records of the log. An insert is one record or more. |
| `system.introspection_state_log` | The state of streams and views every five seconds, with the last error of a view |
| `system.stream_metric_log` | Rows and bytes read and written, by stream |
| `system.errors` | How often each error has occurred, and its last message |
| `system.parts`, `system.part_log` | The parts of tables and streams, and what has become of them |
| `system.query_log` | What each query has read, returned and used, how long it took and its error, if the configuration has the section below |
| `system.mutations` | `ALTER … DELETE` and `UPDATE`, and whether they are done |
| `system.metrics`, `system.events`, `system.asynchronous_metrics` | Numbers of now, sums since the start, and numbers of the machine |

The server collects some of these numbers only if its configuration says so. The
built-in one does; a file of your own needs these lines, which are also those for
the metrics below:

```yaml
stream_metric_log: { database: system, table: stream_metric_log, collect_interval_milliseconds: 5000 }
introspection_state_log: { database: system, table: introspection_state_log, collect_interval_milliseconds: 5000 }
prometheus: { endpoint: /metrics, port: 9363, metrics: true, events: true, asynchronous_metrics: true, materialized_view: true }
```

The log of queries is there if the configuration has its section, as in Proton:

```yaml
query_log: { partition_by: to_YYYYMM(event_date), ttl: event_date + INTERVAL 30 DAY, flush_interval_milliseconds: 7500 }
query_masking_rules: { rule: { name: cards, regexp: '[0-9]{16}', replace: '****' } }
```

```sql ignore
SELECT query, query_duration_ms, read_rows, exception FROM system.query_log
WHERE type != 'QueryStart' ORDER BY query_duration_ms DESC LIMIT 10
```

The query log excludes passwords and keys. Masking rules apply to all server
messages. `log_queries = 0` leaves a query out, `log_insert_query = 1` takes inserts
in, `log_queries_min_query_duration_ms` asks only for slow ones, and
`log_comment` puts a text of yours beside it.

`KILL QUERY WHERE query_id = '…'` ends a query. A view with an error tries again
by itself, after a longer time each time. `SYSTEM PAUSE MATERIALIZED VIEW v` and
`SYSTEM RESUME MATERIALIZED VIEW v` stop it and let it go on from its checkpoint.

## Metrics

Prometheus finds all numbers at `http://localhost:9363/metrics`.

| Worth an alert | When |
|---|---|
| `ProtonAsyncMetrics_DiskAvailable_default` | Bytes that are free on the disk get few |
| `ProtonAsyncMetrics_MemoryResident` | The memory of the server comes near that of the machine |
| `ProtonMaterializedView_QueryStatus` | A value other than 3 for several minutes indicates a stopped view |
| `ProtonProfileEvents_FailedInsertQuery` | Grows |

`http://localhost:3218/proton/ping` answers `{"status":"UP"}`, for a load balancer
or whatever starts the server again.

## Memory and limits

Limits are settings of queries, best in the profiles of the users:

| Setting | |
|---|---|
| `max_memory_usage` | Bytes that one query may take. One that wants more ends with the error 241. |
| `max_memory_usage_for_user` | Bytes for all queries of a user together. |
| `max_bytes_before_external_group_by`, `max_bytes_before_external_sort` | At this threshold, `GROUP BY` or `ORDER BY` starts using disk to steady memory use. Memory can still grow beyond the threshold. Start with half of `max_memory_usage`. |
| `max_bytes_in_join`, `join_algorithm` | The most bytes of the right side of a join. With `grace_hash`, `partial_merge` or `auto` as algorithm, a larger one goes to the disk; the usual algorithm ends with the error 191. |
| `max_execution_time` | Seconds that a query may take. Live queries count too, so set it for users without them. |

In the configuration, `max_concurrent_queries` and `max_connections` limit how
many queries and clients there are at a time. `max_server_memory_usage` is for
all queries together: if they want more, the one that takes most ends with the
error 241. Without it, that is 80 % of the memory of the machine or container
(`max_server_memory_usage_to_ram_ratio`).

The limit covers query memory. In our tests the whole process used up to
twice that amount. Start with half of the memory available to the server.

A `GROUP BY` over at least 500,000 rows can use idle merge workers. Set
`node.query_threads` to cap the worker count, omit it to use all available
workers, or set it to `0` for single-threaded grouping. Queries with
`max_memory_usage` or another memory limit use the main thread. Workers start
for queries lasting over half a second or for many short queries. Each worker
uses about 55 MB and exits after a minute of inactivity. Long queries can
delay merges and inserts. In our tests, one merge took 0.8 seconds during
a long query and 0.6 seconds on its own.

Node.js itself has a limit for its objects, which large states of views can
reach. Shortly before, the server ends the query that takes most. This gives it
8 GB:

```sh
NODE_OPTIONS=--max-old-space-size=8192 npx timeplus server
```

## Users

Without a file the server has the users of Proton, with passwords that everybody
can look up, and `default` without one. Before others can reach the server, name
your own in a file, and the file in the configuration with
`users_config: users.yaml`:

```yaml
users:
  admin:
    password_sha256_hex: 2bb80d537b1da3e38bd30361aa855686bde0eacd7162fef6a25fe97bf527a25b
    networks: { ip: "127.0.0.1" }
    profile: default
    quota: default
    access_management: 1
profiles:
  default:
    max_memory_usage: 2000000000
quotas:
  default: {}
```

`printf %s 'secret' | sha256sum` gives the text for a password. With
`access_management` a user can make others with SQL:

```sql ignore
CREATE USER alice IDENTIFIED BY 'pass' HOST IP '10.0.0.0/8';
GRANT SELECT ON default.* TO alice;
GRANT CREATE TEMPORARY TABLE ON *.* TO alice;
CREATE SETTINGS PROFILE careful SETTINGS max_memory_usage = 1000000000, max_execution_time = 60 TO alice;
CREATE QUOTA daily FOR INTERVAL 1 day MAX queries = 1000 TO alice;
```

The second grant lets Alice use `table(…)`. Users from the file are changed in
the file, those made with SQL by `ALTER USER`.

<a id="damaged-local-parts"></a>

### Recover local parts

Startup checks the stored hashes of active local MergeTree data files, including
files that count-only queries would skip. This adds sequential reads at startup.
A damaged part needs a complete replacement at the same mutation version.
Until then, queries to that stream return an error and the original files stay
in place. Other streams remain available. Preserve the directory and restore the part from a consistent
backup before restarting. Remote data still loads on demand.
