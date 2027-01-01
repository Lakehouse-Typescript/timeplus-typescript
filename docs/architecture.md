# How the code is laid out

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

The engine is a port of [Timeplus Proton](https://github.com/timeplus-io/proton) 3.0.33 to TypeScript. Queries give the same rows, the same
types, the same column names and the same errors as Proton does.

| Folder | What it holds |
| --- | --- |
| `src/common` | Byte strings, byte readers and writers, errors, settings, hashes, codecs |
| `src/columns` | Columns and their builders |
| `src/types` | Types, their names, the common type of several types |
| `src/serialization` | Values as bytes and as text, one file for each group of types |
| `src/formats` | `JSONEachRow`, `CSV`, `Native` and the other formats |
| `src/parser` | Lexer, parser, syntax tree, printing of the tree |
| `src/functions` | Functions, by subject |
| `src/aggregates` | Aggregate functions and their combinators |
| `src/interpreter` | From the syntax tree to a plan: names, types, expressions, statements |
| `src/processors` | The steps of a running query, historical and streaming |
| `src/storage` | Streams, their log and their columnar parts, other tables, the catalog |
| `src/connectors` | Kafka and other outside systems |
| `src/server` | Native protocol, HTTP, PostgreSQL wire protocol, command line |

## Rules

**Text is bytes.** Inside the engine a string is a byte string: a JavaScript string whose characters are the bytes of the text
(`src/common/bstr.ts`). Conversion happens at the edges. `"é"` in source code is one character and two bytes, so write `encodeUtf8("é")`.

**Columns are immutable.** Functions return new columns. Slices share memory and may start at a nonzero array or string offset. Call
`compact()` before processing `data` as a whole.

**Use typed arrays in hot loops.** For 64-bit columns, access the 32-bit words through `ColumnVector.words` to keep `bigint` conversion outside the row loop.

**The core runs in browsers.** Only `src/server`, `src/connectors` and the disk part of `src/storage` may import `node:` modules.

**Worker threads handle large merges and aggregations.** Long operations periodically
yield to other work (`src/processors/turns.ts`). In Node.js, workers merge large parts on
local disk and write stream rows from the log (`src/storage/threads`). Workers use the
files and table definition to write new parts in temporary directories. The main
thread handles the remaining work and picks up interrupted tasks when a worker exits.

**Parallel grouping preserves query results.** For a `GROUP BY` over at least 500,000
rows in local parts, the main thread and available workers each group a portion of
the input. The main thread combines their results in input order to preserve row
order, error reporting and counters. Queries with floating-point sums, functions
that retain many values, or a memory limit run on the main thread.

Grouping starts immediately. Workers can join as they finish a merge or start up.
The engine starts new workers when the estimated remaining time reaches half a
second, or when shorter queries together reach that threshold within a minute.

**Errors have Proton's code and text.** `throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "…")`.
