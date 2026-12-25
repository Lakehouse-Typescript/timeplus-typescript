#!/usr/bin/env node
import { runServer } from "./server/main.ts";

const [, , command = "", ...args] = process.argv;
if (command === "server") await runServer(args);
else {
	process.stderr.write("Use one of the following commands:\ntimeplus-ts server [args]\n");
	process.exitCode = 1;
}
