# Compatibility with Proton

The engine is written after the source code of Timeplus Proton 3.0.33 and is
compared with the real one all the time. The measure is the same rows, the same
types, the same column names and the same errors.

## What is compared

| | |
|---|---|
| Proton's SQL tests | 1,753 of 1,755 give the same output |
| Proton's tests with shell scripts | 254 of 257, run with the real `proton client` |
| Proton's streaming tests | 820 of 828: the same rows, rows in another order where the order is free, or the rows that the test expects |
| Examples in the documentation of Timeplus | 1,285 of 1,291, not counting what differs by nature: random values, times, paths |
| Files | 40 streams, tables and logs, written by one and read by the other, in both directions |
| Crashes | Killed over 250 times in the middle of inserts, merges and views: every row of a stream or table whose insert was answered is there, once. Views go on from their last checkpoint and write what came after it again, as in Proton |
| Long run | 17 million rows in 14 minutes with live queries, none lost or doubled, level memory |
| Drivers | Python, Go, Java over TCP and HTTP, JavaScript: the same programs give the same output |
| Random queries | Expressions, joins, aggregations and formats, side by side |

The programs that compare are in the folder `conformance` of the repository.

## Data folders

Streams keep Proton's files: the log (`nativelog`), and columns in parts
(`store`), byte for byte. A stream moves from one to the other with its folders.
The list of tables is in `metadata` as `.sql` files, which you can read.

## Where it goes a step further

- Live results over HTTP arrive as soon as there is a row, in every format and
  with compression.
- A materialized view with `LIMIT` stores exactly that many rows.
- Row policies hold for new rows of a stream as they do for stored ones.
- An `enum` column that an insert leaves out gets the first value of the type,
  so the row can be read.
- `DETACH DATABASE` works with views in the database.
- Aggregate functions in Python get their rows for every key of `GROUP BY`. In
  Proton they get none if the key has 8 bits, as `bool` or `number % 3` have.
- `role_arn` works for tables and disks in S3 and for databases of Iceberg. In
  Proton only `python_requirements` takes it.
- The library runs in browsers, on data in memory.

## Numbers

`sin`, `cos`, `tan`, `cbrt` and `tgamma` can differ in the last digit of a
`float64`, because each system has its own mathematical library. For example,
`cbrt(27)` is `3` here and `3.0000000000000004` there.

## Good to know

- One process works on a data folder at a time.
- Int64 values come to JavaScript as `bigint` and decimals as strings, so that
  no digit is lost. [Options](api.md) turn them into numbers.
