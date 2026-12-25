#!/usr/bin/env node
/** The program `timeplus-ts`. */

const [, , command = "", ...args] = process.argv;
switch (command) {
	case "server": {
		const { runServer } = await import("./server/main.ts");
		await runServer(args);
		break;
	}
	case "client": {
		const { runClient } = await import("./client/client.ts");
		process.exitCode = (await runClient(args)) & 255;
		break;
	}
	case "local": {
		const { runLocal } = await import("./client/local.ts");
		process.exitCode = (await runLocal(args)) & 255;
		break;
	}
	default:
		process.stderr.write(
			"Use one of the following commands:\ntimeplus-ts client [args]\ntimeplus-ts server [args]\ntimeplus-ts local [args]\n",
		);
		process.exitCode = 1;
}
