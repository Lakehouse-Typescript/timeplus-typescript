# How the code is laid out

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

**Columns do not change.** Functions make new columns. Slices share memory, so offsets of arrays and strings need not start at zero: use
`compact()` before working on `data` as a whole.

**No bigint in hot loops.** 64-bit columns give access to their 32-bit words (`ColumnVector.words`). A loop over rows works on typed arrays.

**The core runs in browsers.** Only `src/server`, `src/connectors` and the disk part of `src/storage` may import `node:` modules.

**One thread does all but write large parts and group many rows.** Work that takes long lets others have their turn
(`src/processors/turns.ts`). In Node.js, larger merges of parts on a local disk run in worker threads (`src/storage/threads`). While there is
such a thread, it also writes the rows of streams that come from the log. A worker knows nothing but files and the definition of the table: it
writes new parts into temporary folders, and all else is done by the main thread. What needs more than that is done there too, and so is what a
worker that dies leaves undone.

**Threads change nothing but the time that a query takes.** A `GROUP BY` over 500,000 rows or more of parts on a local disk is cut into pieces.
Threads that have nothing else to do group some of them, the main thread groups others and puts the groups of all together in the order of the
rows. So the answer, the order of its rows, errors and what is counted are those of one thread. Where that would not be so, a query stays in the
main thread: with sums of floats, with functions that keep many values, and with a limit for memory. No query waits for a thread to start or for
a merge to end: it begins alone, and threads that are ready or free later join it. New ones are started only if the rest of the query will take
half a second or more, or if short queries have taken so long together within a minute.

**Errors have Proton's code and text.** `throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "…")`.
