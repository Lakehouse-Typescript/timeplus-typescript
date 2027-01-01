# Compatibility with Proton

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[What is compared](#what-is-compared) · [Settings](#settings) · [Data folders](#data-folders) · [Where it goes a step further](#where-it-goes-a-step-further) · [In the browser](#in-the-browser) · [Numbers](#numbers) · [Good to know](#good-to-know)

The engine is written after the source code of Timeplus Proton 3.0.33 and is
compared with the real one all the time. The measure is the same rows, the same
types, the same column names and the same errors.

## What is compared

| | |
|---|---|
| Proton's SQL tests | 1,771 of 1,773 give the same output |
| The same tests in Chromium | 1,764 of 1,773, see [In the browser](#in-the-browser) |
| Proton's tests with shell scripts | 256 of 257, run with the real `proton client` |
| Proton's streaming tests | 826 of 828: the same rows, rows in another order where the order is free, or the rows that the test expects. The last two change from run to run in Proton too: one reads a stream three times in one query, and any reader can be first; the other shows a sum every millisecond while rows reach three shards |
| Examples in the documentation of Timeplus | 1,285 of 1,291 after excluding variable output such as random values, times and paths |
| Files | 40 streams, tables and logs, written by one and read by the other, in both directions |
| Crashes | Killed over 1,000 times in the middle of inserts, merges, views and changes of tables: every row of a stream or table whose insert was answered is there, once. Views go on from their last checkpoint and write what came after it again, as in Proton |
| Long run | 17 million rows in 14 minutes with live queries, none lost or doubled, level memory |
| Drivers | Python, Go, Java over TCP and HTTP, JavaScript: the same programs give the same output |
| Random queries | Expressions, joins, aggregations and formats, side by side |

The programs that compare are in the folder `conformance` of the repository.

## Settings

All names are accepted: the 1,021 settings of queries, the 174 of streams and
tables and the 94 of the server, with the types, defaults and checks of Proton.
Statements, profiles, drivers and configuration files work as they are. What
changes rows, errors, texts, limits or stored data does the same as in Proton.

The engine manages the following settings automatically.

| Settings for | What the engine does |
|---|---|
| Threads, caches, sizes of buffers, compiled code, ways to read files | It chooses them. The rows are the same with every value. |
| Replicas, shards and clusters | One server has all data. `remote` reads from other servers. |
| Profilers and traces of the program | The tools of Node.js look inside, for example `node --prof`. |
| Settings reserved by Proton for internal use | The value is kept and shown in `system.settings`. |

`test/settings/without-effect.ts` lists each of these names with its reason, and
a test takes care that the list is right.

## Data folders

Streams keep Proton's files: the log (`nativelog`), and columns in parts
(`store`), byte for byte. Each server keeps its own list of streams. So this is
how a stream moves to the other one with its files:

1. Make it there with the same statement and the same id:
   `CREATE STREAM orders UUID '…' (…)`. The id is in `system.tables`.
2. Stop both servers.
3. Copy `store/<id>` and the folders in `nativelog/<database>` whose names begin
   with the id over those that are there.

With few rows, [a file](operation.md#a-single-stream) is quicker. The definitions
of streams and tables are SQL in text files, which you can read: in
`metadata/versions`, and for tables with an engine of their own in `store`.

## Where it goes a step further

- Live results over HTTP arrive as soon as there is a row, in every format and
  with compression.
- A materialized view with `LIMIT` stores exactly that many rows.
- A materialized view that writes into a `MergeTree` or `Memory` table does so
  within a second. In Proton the rows wait until there are a million of them.
- Row policies hold for new rows of a stream as they do for stored ones.
- After a crash the rows of a stream are there once, also if `UPDATE`, `DELETE` or
  `RENAME COLUMN` came just before it.
- An `enum` column that an insert leaves out gets the first value of the type,
  so the row can be read.
- Limits for queries in the configuration, such as `max_rows_to_read` or
  `max_execution_time`, hold for queries only. In Proton they also end views and
  changes of tables, and rows are missing then.
- `DETACH DATABASE` works with views in the database.
- Aggregate functions in Python get their rows for every key of `GROUP BY`. In
  Proton they get none if the key has 8 bits, as `bool` or `number % 3` have.
- `role_arn` works for tables and disks in S3 and for databases of Iceberg. In
  Proton only `python_requirements` takes it.
- `IN`, `JOIN` and `DISTINCT` find equal values of type `json`. In Proton values
  that have paths without a type are equal only within one block of rows.
- Files for rows with errors (`input_format_record_errors_file_path`) stay inside
  the folder for the files of users.
- Passwords and keys in the settings of streams, tables, disks and named
  collections stay out of the log of queries and of the list of those that run,
  as those of functions and users do in Proton.
- The library runs in browsers, on data in memory.

## In the browser

The library is the same there, with data in memory. `conformance/browser-tests.ts`
runs Proton's SQL tests in pages of Chromium. Of the nine that differ, eight need
what only a server has: files of its machine, ports, other servers, threads that
wait or are watched, facts of the operating system. The result of the ninth
depends on when parts are merged, as it does in Proton.

Live queries, materialized views, `AbortSignal`, functions in JavaScript and all
file formats are tried in a page, in a worker, and in a page whose policy
forbids `eval`. Functions in JavaScript need `eval`; all else works without it.
A page that has run all 1,773 tests one after the other holds 88 MiB. The bundles
of esbuild and of webpack are both tested this way.

## Numbers

`sin`, `cos`, `tan`, `cbrt` and `tgamma` can differ in the last digit of a
`float64`, because each system has its own mathematical library. For example,
`cbrt(27)` is `3` here and `3.0000000000000004` there.

## Good to know

- One process works on a data folder at a time.
- A copy of the data folder is a complete backup, and a server that starts with
  it goes on from there. [Operation](operation.md) says how to make one;
  `BACKUP` and `RESTORE` answer with that advice.
- To preserve all digits, JavaScript receives Int64 values as `bigint` and
  decimals as strings. [Options](api.md) convert them to numbers.
