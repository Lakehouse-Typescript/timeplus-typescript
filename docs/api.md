# Programming interface

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Open and close](#open-and-close) · [Run statements](#run-statements) · [Live queries](#live-queries) · [Files and formats](#files-and-formats) · [Types](#types) · [Users and connections](#users-and-connections) · [Errors](#errors)

Everything here comes from `timeplus-typescript`, in Node.js and in browsers.
Ports for clients are in `timeplus-typescript/server`, see
[server](server.md#ports-for-the-database-of-a-program).

## Open and close

```ts
import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open({
	path: "./data",
	settings: { max_block_size: 8192 },
	log: (level, source, message) => console.error(level, source, message),
	logLevel: "warning",
});
await db.exec("CREATE STREAM IF NOT EXISTS events (id int64, kind string)");
await db.close();
```

| Option | |
|---|---|
| `path` | In Node.js, set a directory to persist data. The default keeps all data in memory. |
| `files` | A place of your own for the data: an object with the methods of `Files`. |
| `settings` | [Settings](https://docs.timeplus.com/query-settings) that every connection starts with. |
| `values` | [What some types become](#types). |
| `timeZone` | The time zone of times that name none. It is `UTC` if you leave it out. |
| `workers` | Worker threads merge parts, write data to disk and assist large `GROUP BY` queries. Set `false` to run these tasks on the main thread. |
| `log`, `logLevel` | Gets the messages of the engine, such as that a view starts again after an error. |

Materialized views and tasks run from `open()` to `close()`. `close()` ends all
queries and writes down what is in memory. The database has
`Symbol.asyncDispose`, so `await using db = await Timeplus.open()` closes it at
the end of the block.

Queries over millions of rows take less time in a program that starts with
`node --heap-growing-percent=100 --no-allocation-site-pretenuring app.js`, because
Node.js then looks for garbage less often. The server sets both by itself.

### A program in one file

A bundler can put the program and the library into one file. The code of the
worker threads becomes a second file next to it:

```sh
npx esbuild app=src/app.ts merge-worker=timeplus-typescript/merge-worker \
	--bundle --platform=node --format=esm --out-extension:.js=.mjs --outdir=dist
node dist/app.mjs
```

With `workers: false` the first file is enough.

## Run statements

```ts
import { Timeplus } from "timeplus-typescript";

interface User {
	id: number;
	name: string;
}

const db = await Timeplus.open();
await db.exec("CREATE STREAM users (id int32, name string DEFAULT 'nobody'); CREATE VIEW names AS SELECT name FROM table(users)");

// Many rows at once. Columns that are left out get their default.
await db.insert("users", [{ id: 1, name: "Ada" }, { id: 2, name: "Grace" }, { id: 3 }]);

// Parameters stand in the query with their type.
const { rows, columns } = await db.query<User>("SELECT id, name FROM table(users) WHERE name = {name:string}", { name: "Ada" });
console.log(rows[0]?.id, columns);

console.log((await db.query("SELECT name FROM names ORDER BY name")).rows);
await db.close();
```

```text
1 [ { name: 'id', type: 'int32' }, { name: 'name', type: 'string' } ]
[ { name: 'Ada' }, { name: 'Grace' }, { name: 'nobody' } ]
```

- `query(sql, parameters, options)` runs one statement and gives all rows.
- `stream(sql, parameters, options)` gives rows [as they come](#live-queries).
- `exec(sql, options)` runs several statements with `;` in between.
- `insert(table, rows, options)` adds objects or arrays, from an array or from
  anything that `for await` can read. All rows are stored when it returns.

A query sees what was inserted before it, in `table(…)` too. The type in
`query<User>` is what you say the rows are.

| Option | |
|---|---|
| `settings` | Settings for this statement alone. |
| `signal` | An `AbortSignal` that ends the statement. It then throws the reason. |
| `queryId` | The name of the query in `system.processes`. |
| `values` | [What some types become](#types), for `query` and `stream`. |
| `rowMode` | `"array"` gives rows as arrays, for `query` and `stream`. |
| `columns` | The columns to fill, for `insert`. Rows that are arrays have their values in this order. |
| `ignoreUnknown` | Lets `insert` skip properties outside the table schema. |

## Live queries

A query on a stream goes on for ever and gives rows that arrive from now on.
`stream()` returns once the query listens.

```ts
import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open();
await db.exec("CREATE STREAM clicks (page string)");

const pages = await db.stream<{ page: string; n: bigint }>("SELECT page, count() AS n FROM clicks GROUP BY page EMIT ON UPDATE");
await db.insert("clicks", [{ page: "/" }, { page: "/docs" }, { page: "/" }]);

const seen = new Map<string, bigint>();
for await (const { page, n } of pages) {
	seen.set(page, n);
	if (seen.size === 2) break;
}
console.log(seen);
await db.close();
```

```text
Map(2) { '/' => 2n, '/docs' => 1n }
```

Leaving the loop ends the query. So do `close()`, a `signal` and the end of the
database. `for await (const rows of pages.batches())` gives the rows in the
groups in which the engine makes them, which is the fastest way to read many.

A query with a `LIMIT` ends by itself, and `query()` takes it too.
`seek_to` starts with rows that are there already:

```ts
import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open();
await db.exec("CREATE STREAM clicks (page string)");
await db.insert("clicks", [{ page: "/" }, { page: "/docs" }]);
const { rows } = await db.query("SELECT page FROM clicks LIMIT 2 SETTINGS seek_to = 'earliest'");
console.log(rows);
await db.close();
```

```text
[ { page: '/' }, { page: '/docs' } ]
```

## Files and formats

`insertFormat` and `queryFormat` work with the content of files, in all of the
[formats](https://docs.timeplus.com/data-formats) that Proton knows, such as
`JSONEachRow`, `CSVWithNames`, `Avro` and `Parquet`.

```ts
import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open();
await db.exec("CREATE STREAM users (id int32, name string)");
await db.insertFormat("users", "CSVWithNames", "id,name\n1,Ada\n2,Grace\n");

const json = await db.queryFormat("SELECT id, name FROM table(users) ORDER BY id", "JSONEachRow");
console.log(await json.text());

const parquet = await db.queryFormat("SELECT id, name FROM table(users)", "Parquet");
await db.insertFormat("users", "Parquet", await parquet.bytes());
await db.close();
```

```text
{"id":1,"name":"Ada"}
{"id":2,"name":"Grace"}
```

Data goes in as text, as bytes, or in pieces, such as from a file or the body
of a request. What comes out is `text()`, `bytes()`, or pieces in a
`for await` loop, and has a `contentType` for an answer over HTTP.

## Types

| SQL | JavaScript | |
|---|---|---|
| `bool` | `boolean` | |
| `int8` … `int32`, `uint8` … `uint32`, `float32`, `float64` | `number` | |
| `int64` … `int256`, `uint64` … `uint256`, `interval` | `bigint` | `values: { int64: "number" }` gives numbers |
| `decimal` | `string` | `values: { decimal: "number" }` gives numbers |
| `string`, `fixed_string` | `string` | `values: { string: "bytes" }` gives a `Uint8Array` |
| `datetime`, `datetime64` | `Date` | `values: { datetime: "string" }` keeps all digits |
| `date`, `date32` | `string` | such as `2026-02-28` |
| `uuid`, `ipv4`, `ipv6`, `enum8`, `enum16` | `string` | |
| `array(T)` | `Array` | |
| `tuple(a A, b B)`, `tuple(A, B)` | object, `Array` | an object if the elements have names |
| `map(K, V)` | `Map` | |
| `json` | the plain object | |
| `variant`, `dynamic` | as the type of the value | |
| `nullable(T)` | `null` or the value | |

`insert()` and parameters take the same values. They also take text as SQL
reads it, numbers for `bigint` and the other way round, objects for maps, and
ISO strings for times. A JavaScript `Date` gives the same instant in every
time zone. The declared type sets the precision, including inside arrays,
tuples and maps. Values between ticks round down to the preceding tick.

For an array of rows, `insert()` validates the entire array in memory before
writing the first row. A type mismatch rejects the array and reports the
column and the zero-based row number. This guarantee covers input validation.
Once writing starts, storage and downstream writers determine which blocks
are committed.

For bounded memory, pass a generator or another iterable. Each block is
validated and written as it arrives. Earlier blocks stay written if a later
row fails validation. Row numbers count from the start of the input.

`count()` is a `uint64` and so a `bigint`. `values: { int64: "number" }` in
`open()` makes it a number everywhere, which `JSON.stringify` can write.

## Users and connections

The object from `open()` is a connection as the user `default`, who may do
everything. `connect()` gives more of them, with settings, temporary streams
and a user of their own. The statements of a connection can run side by side.
With the setting `query_mode = 'table'`, streams are read like `table(…)`.

```ts
import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open();
await db.exec(`
	CREATE STREAM salaries (name string, amount int32);
	CREATE STREAM news (title string);
	CREATE USER reader IDENTIFIED BY 'secret';
	GRANT SELECT ON news TO reader;
`);
const reader = await db.connect({ user: "reader", password: "secret", settings: { query_mode: "table" } });
console.log((await reader.query("SELECT count() AS n FROM news")).rows);
await reader.query("SELECT * FROM salaries").catch((error) => console.log(error.codeName));
await db.close();
```

```text
[ { n: 0n } ]
ACCESS_DENIED
```

## Errors

Errors of the database are a `TimeplusError`. It has the `code` and the
`codeName` that Proton has for the same error.

```ts
import { Timeplus, TimeplusError } from "timeplus-typescript";

const db = await Timeplus.open();
try {
	await db.query("SELECT * FROM nowhere");
} catch (error) {
	if (error instanceof TimeplusError && error.codeName === "UNKNOWN_STREAM") console.log(error.code, error.message);
	else throw error;
}
await db.close();
```

```text
60 Stream default.nowhere doesn't exist
```
