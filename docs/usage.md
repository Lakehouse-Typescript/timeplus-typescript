# Timeplus TypeScript — Views, browsers and servers

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

The types are for TypeScript 5.2 or later. `require("timeplus-typescript")`
works too.

## Let a view do the work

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

Use the same import in a web page. Bundlers select the browser build automatically. The [browser guide](browser.md) includes a sample page, a worker and configuration for bundlers and content security policies.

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
Set a password before exposing the server to a network. The [server guide](server.md)
also covers opening these ports from your application.

## Guides

- [Features](../FEATURES.md)
- [Programming interface](api.md): opening, queries, live streams, types,
  users, errors
- [In the browser](browser.md): a first page, workers, bundlers, policies
- [Streaming SQL](sql.md): streams, windows, joins, views, changelogs,
  functions of your own
- [Other systems](connectors.md): Kafka, Pulsar, NATS, databases, S3, Iceberg,
  services with HTTP
- [Server and command line](server.md): ports, clients, configuration
- [Operation](operation.md): backup, full disks, logs, metrics, limits,
  users of a server
- [Compatibility](compatibility.md): what is compared with Proton, and the
  results
- [Performance](performance.md): times of usual queries next to those of
  Proton
- [How the code is laid out](architecture.md)

## Handle errors

Import `isTimeplusError` from `timeplus-typescript` or
`timeplus-typescript/errors`. `isTimeplusError(error, 60)` narrows
`error.code` to `60`. Pass `error` alone to match the class. Pass several values to match any one of them. Read `codeName` for the symbolic name.

## Count shards in a query plan

Use `EXPLAIN PIPELINE` with `optimize_skip_unused_shards` enabled. The
three-shard fixture reads one shard for `id = 1` and zero for contradictory
conditions on the same key.

```sh
npm ci
node --experimental-strip-types --test test/stream/prune.test.ts
```
