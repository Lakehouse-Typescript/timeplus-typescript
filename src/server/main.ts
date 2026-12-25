import { readServerConfig, Server } from "./server.ts";

/** `timeplus-ts server [--config-file=…] [-- --key=value …]` */

/** `--name=value` and `--name value`, `-Cvalue` for the configuration file. */
function readArguments(args: readonly string[]): { configFile: string | undefined; overrides: Map<string, string> } {
	let configFile: string | undefined;
	const overrides = new Map<string, string>();
	const queue = [...args];
	while (queue.length > 0) {
		const argument = queue.shift()!;
		if (argument === "--") continue;
		const short = /^-C(.*)$/s.exec(argument);
		const [, name = argument, given] = /^--([^=]+)(?:=(.*))?$/s.exec(argument) ?? [];
		const value = (): string => given ?? queue.shift() ?? "";
		if (short) configFile = short[1] || queue.shift();
		else if (name === "config-file" || name === "config") configFile = value();
		else if (argument.startsWith("--")) overrides.set(name, value());
		else throw new Error(`Unknown argument ${argument}`);
	}
	return { configFile, overrides };
}

export async function runServer(args: readonly string[]): Promise<void> {
	const { configFile, overrides } = readArguments(args);
	const config = readServerConfig(configFile, overrides);
	const levels = ["none", "fatal", "critical", "error", "warning", "notice", "information", "debug", "trace"];
	const level = levels.indexOf(config.string("logger.level", "information"));
	const server = new Server({
		config,
		...(configFile !== undefined && { configPath: configFile }),
		log: (kind, source, message) => {
			if (levels.indexOf(kind) > level) return;
			const time = new Date().toISOString().replace("T", " ").replace("Z", "").replaceAll("-", ".");
			process.stderr.write(`${time} [ ${process.pid} ] {} <${kind[0]!.toUpperCase()}${kind.slice(1)}> ${source}: ${message}\n`);
		},
	});
	await server.start();
	server.engine.log("information", "Application", "Ready for connections.");
	const stop = (): void => {
		server.engine.log("information", "Application", "Received termination signal.");
		void server.stop().then(() => process.exit(0));
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
}
