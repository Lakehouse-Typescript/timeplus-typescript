# timeplus-typescript

A streaming SQL database in TypeScript. A query keeps running and gives new
results while rows come in, and the same query also reads what is stored. It
speaks the SQL of [Timeplus Proton](https://github.com/timeplus-io/proton)
3.0.33. Use it inside of a Node.js program, in a web page, or as a server that
the clients of Proton connect to.

[Quick start](#quick-start) · [In the browser](#in-the-browser) · [Server](#run-it-as-a-server) · [Guides](#guides)

- Streams, time windows, watermarks, joins of streams, changelogs, and
  materialized views that go on where they were after a restart.
- More than 1,300 functions, 80 formats from JSON to Parquet, and functions of
  your own in JavaScript and Python.
- Stores streams in the files of Proton: a log, and columns in parts.
- Runs on its own: no runtime dependencies, no native code.

This is an independent project. Timeplus and Proton are names of Timeplus, Inc.

## Quick start

Use Node.js 22.15 or later.

```sh
npm install github:Lakehouse-Typescript/timeplus-typescript
```

npm gets the code from GitHub with git and builds it, which takes about a minute.
npm 12 does that if the file `.npmrc` of your project has the line
`allow-git=root`. pnpm tells which line it wants in `pnpm-workspace.yaml`. yarn 1
builds it from the long address,
`git+https://github.com/Lakehouse-Typescript/timeplus-typescript.git`.

Save this as `first.mts`, and run it with `node first.mts`. Node.js before 22.18
wants `node --experimental-strip-types first.mts`.

```ts
import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open();
await db.exec("CREATE STREAM purchases (customer string, amount decimal(10, 2))");

// A query on a stream goes on. The loop gets a result whenever there is a new one.
const totals = await db.stream<{ customer: string; total: string }>(
	"SELECT customer, sum(amount) AS total FROM purchases GROUP BY customer EMIT ON UPDATE",
);
await db.insert("purchases", [{ customer: "Ada", amount: 12 }]);

for await (const { customer, total } of totals) {
	console.log(`${customer}: ${total}`);
	if (total === "12") await db.insert("purchases", [{ customer: "Ada", amount: "34.50" }]);
	else break;
}

// table(…) reads what is stored, and ends.
const { rows } = await db.query("SELECT count() AS orders, max(amount) AS largest FROM table(purchases)");
console.log(rows);

await db.close();
```

```text
Ada: 12
Ada: 46.5
[ { orders: 2n, largest: '34.5' } ]
```

`Timeplus.open({ path: "./data" })` keeps everything in a folder and goes on
where it was the next time.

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

```sh
npx timeplus-ts server
```

It opens the ports of Proton, so the programs that work with Proton work with
it: `proton client`, the drivers for Go, Java and Python, HTTP, and the
clients of ClickHouse on port 8123.

```sh
proton client -q "SELECT version()"
curl http://localhost:3218 -d "SELECT 1 + 1"
```

The server listens to other machines too, and the user `default` has no password.
`npx timeplus-ts server -- --listen_host=127.0.0.1` keeps it to this machine. A
program can also open these ports for the database that it uses itself. See the
[server guide](docs/server.md).

## Guides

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

## License

Apache-2.0. The engine follows the source code of Timeplus Proton, which is
under the same license; see [NOTICE](NOTICE).
