# In the browser

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

The library is the same in a web page as in Node.js: streams, windows, joins,
materialized views, all functions and formats. Its data is in memory and lasts as
long as the page.

## Start

With [Vite](https://vite.dev):

```sh
npm create vite@latest page -- --template vanilla-ts --no-interactive
cd page
npm install github:Lakehouse-Typescript/timeplus-typescript
npm run dev
```

Use the [WebSocket example](usage.md#in-the-browser) in `src/main.ts`. Supply your stream URL and an element for each symbol.

The code is about 4.8 MB, or 1.6 MB with gzip, as servers send it. `import()`
gets it when it is needed, so that the page itself is there at once:

```ts check
const { Timeplus } = await import("timeplus-typescript");
const db = await Timeplus.open();
```

## In a worker

A worker keeps the page smooth while queries run. The page sends rows and shows
the results:

```ts check
// src/main.ts
const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
worker.onmessage = ({ data }: MessageEvent<{ symbol: string; average: number }[]>) => {
	document.querySelector("#app")!.textContent = data.map(({ symbol, average }) => `${symbol}: ${average}`).join(", ");
};
worker.postMessage([
	{ symbol: "A", price: 2 },
	{ symbol: "A", price: 3 },
]);
```

```ts check
// src/worker.ts
import { Timeplus } from "timeplus-typescript";

async function start(): Promise<Timeplus> {
	const db = await Timeplus.open();
	await db.exec("CREATE STREAM prices (symbol string, price float64)");
	const averages = await db.stream("SELECT symbol, avg(price) AS average FROM prices GROUP BY symbol EMIT ON UPDATE");
	(async () => {
		for await (const rows of averages.batches()) postMessage(rows);
	})();
	return db;
}

const started = start();
onmessage = async ({ data }: MessageEvent<{ symbol: string; price: number }[]>) => {
	const db = await started;
	await db.insert("prices", data);
};
```

The page shows `A: 2.5`. The worker saves the promise from `start()` and
registers `onmessage` immediately so it can receive messages during startup.
Awaiting that promise inside the handler also works with bundlers that require
`await` to appear inside a function.

## Bundlers

| | |
|---|---|
| Vite | Works as it is. |
| webpack | Works as it is, version 5. |
| esbuild | `npx esbuild src/main.ts src/worker.ts --bundle --minify --format=esm --outdir=dist`. The page names the worker as it is called afterwards: `new URL("./worker.js", import.meta.url)`. |

They tell that the bundle is large, which is right: it is a whole database.

## What a page may do

- `url()` gets data from the server of the page, and from others that allow it
  with [CORS](https://developer.mozilla.org/docs/Web/HTTP/Guides/CORS).
- Under a Content-Security-Policy, `default-src 'self'` is enough for the
  library and its worker. `connect-src` names other servers for `url()`, and
  functions in JavaScript (`CREATE FUNCTION … LANGUAGE JAVASCRIPT`) need
  `script-src 'self' 'unsafe-eval'`.
- Files, ports, Python, and streams in Kafka and other systems are for Node.js.
  `insertFormat()` takes a file that somebody has chosen:

```ts check
import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open();
await db.exec("CREATE STREAM readings (sensor string, celsius float64)");
document.querySelector("input")!.onchange = async ({ target }) => {
	const [file] = (target as HTMLInputElement).files!;
	await db.insertFormat("readings", "CSVWithNames", file!.stream());
};
```
