/** Writes rows of a stream into parts and is killed meanwhile, see `disk-hooks.ts`: node killed-engine.ts <folder> <statement> */

import { startOnDisk } from "./on-disk.ts";

const [folder, statement] = process.argv.slice(2);
const client = await startOnDisk(folder!);
await client.fill("a", statement!);
console.log("It is still alive");
await client.engine.stop();
