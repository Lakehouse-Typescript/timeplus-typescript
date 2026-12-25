import { decodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { type LogLevel, logLevels } from "../../common/loggers.ts";
import { checkSchema, textOf } from "./json.ts";
import type { Answer, RestRequest } from "./request.ts";

/** `/v1/log_level`: which messages are written down. */

const capitalized = (level: LogLevel): string => level[0]!.toUpperCase() + level.slice(1);

export function getLogLevels(request: RestRequest): Answer {
	const known = request.context.engine.loggers?.list() ?? [];
	const loggers = known.map(([name, level]) => ({ name: decodeUtf8(name), level_name: capitalized(level) }));
	return request.done({ data: { loggers, total_count: loggers.length } });
}

/** The levels in the order in which Proton names them. */
const knownLevels = ["trace", "notice", "debug", "warning", "fatal", "error", "critical", "test", "information", "none"];

const statusByError: Readonly<Record<string, number>> = {
	BAD_ARGUMENTS: 400,
	ACCESS_DENIED: 403,
	RESOURCE_NOT_INITED: 503,
	TIMEOUT_EXCEEDED: 408,
};

export async function setLogLevel(request: RestRequest): Promise<Answer> {
	const payload = await request.payload();
	const refusal = request.refuseIf(checkSchema({ required: { level: "string" }, optional: { logger_name: "string" } }, payload));
	if (refusal) return refusal;
	const [level, name] = [textOf(payload.level), textOf(payload.logger_name)];
	if (!(logLevels as readonly string[]).includes(level.toLowerCase())) {
		return request.refuse("BAD_REQUEST_PARAMETER", `Invalid log level. Valid levels are: ${knownLevels.join(", ")}`);
	}
	if (/[';"\\]/.test(name)) return request.refuse("BAD_REQUEST_PARAMETER", "Logger name contains invalid characters");
	const query = `SYSTEM SET LOG LEVEL '${level}'${name === "" ? "" : ` FOR '${name}'`}`;
	try {
		await request.run(query);
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		if (error.codeName === "BAD_ARGUMENTS" && name !== "") {
			const hint = "Use SYSTEM SHOW LOGGERS to check existing loggers first.";
			return request.refuse("BAD_ARGUMENTS", `No loggers found matching pattern '${name}'. ${hint}`);
		}
		return request.refuse(error.code, `Failed to set log level: ${decodeUtf8(error.message)}`, statusByError[error.codeName] ?? 500);
	}
	return request.done({
		data: {
			success: true,
			message: `Log level changed to '${level}' for ${name === "" ? "all loggers" : `logger '${name}'`}`,
			level,
			logger_name: name === "" ? "all" : name,
			query,
		},
	});
}
