# Timeplus TypeScript - Query live streams and historical data with SQL

Follow new events with a streaming query, then use SQL to read the event history as a table. This independent implementation of [Timeplus Proton](https://github.com/timeplus-io/proton) SQL runs in Node.js and browsers. Proton clients can also connect to the Node.js server.

Node.js 22.15+ · [`timeplus-typescript` on npm](https://www.npmjs.com/package/timeplus-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/timeplus-typescript/blob/main/FEATURES.md) · [Views, browsers and servers](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

## Quick start

Track Ada’s running total across two purchases. The data stays in memory.

```sh
npm install timeplus-typescript
```

Save this as `purchases.mts` and run `node --experimental-strip-types purchases.mts`. The subscription starts before the first insert so it sees both purchases.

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

Ada spends 12, then 34.50. The running total reaches 46.50. The final query reads both purchases with `table(purchases)` and returns the order count and largest amount.

```text
Ada: 12
Ada: 46.5
[ { orders: 2n, largest: '34.5' } ]
```

Use `Timeplus.open({ path: "./data" })` to keep streams on disk and resume after a restart.

## In the browser

Bundlers select an in-memory engine with the same import. Try the [browser setup](docs/browser.md) with the [WebSocket example](docs/usage.md#in-the-browser) to display one-second price averages.

[SQL reference](docs/sql.md) · [Connectors](docs/connectors.md) · [Server](docs/server.md) · [Compatibility](docs/compatibility.md)

Timeplus and Proton are names of Timeplus, Inc.

## Command line

Run `npx timeplus --help` to see available options. Run `npx timeplus --version` to check the installed version.

Try `npx timeplus local -q "SELECT 40 + 2 AS answer"` for a one-row local query. Use `npx timeplus local --help` to find the options for reading a file or a pipe.

## Run the example locally

From the repository root, run `npm run demo` after installing dependencies to try the [local example](examples/quickstart.mts). Ada’s running total moves from 12 to 46.5.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `timeplus`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `timeplus` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/timeplus" --version
```
