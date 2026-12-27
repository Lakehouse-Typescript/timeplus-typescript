# Timeplus TypeScript — Streaming SQL for live and stored data

Query live streams and stored rows in TypeScript with a streaming SQL database based on Timeplus Proton. Run [Timeplus Proton](https://github.com/timeplus-io/proton) 3.0.33 SQL in Node.js, in a browser, or through a server that accepts Proton clients.

[Quick start](#quick-start) · [Query plans](#count-shards-in-a-query-plan) · [Features](https://github.com/Lakehouse-Typescript/timeplus-typescript/blob/main/FEATURES.md) · [In the browser](#in-the-browser) · [Server](#run-it-as-a-server) · [Guides](#guides)

- Streams, time windows, watermarks, joins of streams, changelogs, and
  materialized views that resume from checkpoints after a restart.
- More than 1,300 functions, 80 formats from JSON to Parquet, and functions of
  your own in JavaScript and Python.
- Store streams in Proton’s on-disk format, with an append log and columnar parts.
- Runs entirely in TypeScript with zero runtime dependencies.

This is an independent project. Timeplus and Proton are names of Timeplus, Inc.

## Quick start

Follow two purchases as they change a running total, then query the stored
rows. This example runs in memory on Node.js 22.15 or later.

```sh
npm install timeplus-typescript
```

Save this as `purchases.mts` and run `node purchases.mts`. On Node.js 22.15–22.17,
use `node --experimental-strip-types purchases.mts`.

```ts
import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open();
try {
	await db.exec("CREATE STREAM purchases (customer string, amount decimal(10, 2))");

	// Subscribe before the first insert so the loop sees both totals.
	const totals = await db.stream<{ customer: string; total: string }>(
		"SELECT customer, sum(amount) AS total FROM purchases GROUP BY customer EMIT ON UPDATE",
	);
	await db.insert("purchases", [{ customer: "Ada", amount: 12 }]);

	let updates = 0;
	for await (const { customer, total } of totals) {
		console.log(`${customer}: ${total}`);
		if (++updates === 2) break;
		await db.insert("purchases", [{ customer: "Ada", amount: "34.50" }]);
	}

	// table(…) reads the stored rows and finishes.
	const { rows } = await db.query("SELECT count() AS orders, max(amount) AS largest FROM table(purchases)");
	console.log(rows);
} finally {
	await db.close();
}
```

```text
Ada: 12
Ada: 46.5
[ { orders: 2n, largest: '34.5' } ]
```

The stream stays open for future purchases. Counting updates lets the
loop finish after the second result regardless of how the decimal is
formatted. Use `table(purchases)` for a finite query over stored rows.

Pass `Timeplus.open({ path: "./data" })` to keep data on disk. Reopen the
same directory to resume from the saved state.

The types are for TypeScript 5.2 or later. `require("timeplus-typescript")`
works too.

### Let a view do the work

A materialized view runs in the background and stores its results.

```ts
import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open();
await db.exec(`
	CREATE STREAM readings (sensor string, celsius float64, at datetime64(3));

	CREATE MATERIALIZED VIEW per_minute AS
	SELECT window_start AS minute, sensor, avg(celsius) AS average, count() AS n
	FROM tumble(readings, at, 1m)
	GROUP BY minute, sensor;
`);

const minutes = await db.stream("SELECT minute, sensor, average FROM per_minute", {}, { values: { datetime: "string" } });
await db.insert("readings", [
	{ sensor: "roof", celsius: 20, at: "2026-01-01 12:00:10" },
	{ sensor: "roof", celsius: 21, at: "2026-01-01 12:00:50" },
	{ sensor: "roof", celsius: 25, at: "2026-01-01 12:01:20" },
]);

for await (const minute of minutes) {
	console.log(minute);
	break;
}
await db.close();
```

The first reading of 12:01 completes the minute before it.

```text
{ minute: '2026-01-01 12:00:00.000', sensor: 'roof', average: 20.5 }
```

## In the browser

The same import works in a web page. Bundlers pick the build for browsers by
themselves; it keeps its data in memory and has everything of the engine:
streams, views, functions, formats. The [browser guide](docs/browser.md) has a
page to start with, a worker, and what bundlers and policies need.

```ts check
import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open();
await db.exec("CREATE STREAM trades (symbol string, price float64)");

const socket = new WebSocket("wss://example.com/trades");
socket.onmessage = ({ data }) => db.insertFormat("trades", "JSONEachRow", data);

const averages = await db.stream<{ symbol: string; average: number }>(
	"SELECT symbol, avg(price) AS average FROM tumble(trades, 1s) GROUP BY symbol, window_start",
);
for await (const { symbol, average } of averages) document.querySelector(`#${symbol}`)!.textContent = average.toFixed(2);
```

## Run it as a server

The installed command is `timeplus`. Its aliases are `timeplus-ts` and `timeplus-typescript`.

```sh
npx timeplus-ts server -- --listen_host=127.0.0.1
```

This command binds the server to loopback for local use. Connect with `proton client`,
the Go, Java or Python drivers, HTTP, or a ClickHouse client on port 8123.

```sh
proton client -q "SELECT version()"
curl http://localhost:3218 -d "SELECT 1 + 1"
```

The default configuration accepts remote connections and uses an empty password for `default`.
Set a password before exposing the server to a network. The [server guide](docs/server.md)
also covers opening these ports from your application.

## Guides

- [Features](FEATURES.md)
- [Programming interface](docs/api.md): opening, queries, live streams, types,
  users, errors
- [In the browser](docs/browser.md): a first page, workers, bundlers, policies
- [Streaming SQL](docs/sql.md): streams, windows, joins, views, changelogs,
  functions of your own
- [Other systems](docs/connectors.md): Kafka, Pulsar, NATS, databases, S3, Iceberg,
  services with HTTP
- [Server and command line](docs/server.md): ports, clients, configuration
- [Operation](docs/operation.md): backup, full disks, logs, metrics, limits,
  users of a server
- [Compatibility](docs/compatibility.md): what is compared with Proton, and the
  results
- [Performance](docs/performance.md): times of usual queries next to those of
  Proton
- [How the code is laid out](docs/architecture.md)

## Handle errors

Import `isTimeplusError` from `timeplus-typescript` or
`timeplus-typescript/errors`. `isTimeplusError(error, 60)` narrows
`error.code` to `60`. Pass several values to match any of them, or just
`error` to match the class. Read `codeName` for the symbolic name.

## Count shards in a query plan

Use `EXPLAIN PIPELINE` with `optimize_skip_unused_shards` enabled. The
three-shard fixture reads one shard for `id = 1` and zero for contradictory
conditions on the same key.

```sh
npm ci
node --experimental-strip-types --test test/stream/prune.test.ts
```

## License

Apache-2.0. The engine follows the source code of Timeplus Proton, which is
under the same license; see [NOTICE](NOTICE).
