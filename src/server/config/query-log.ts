import { encodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { textReplacer } from "../../functions/text/replace.ts";
import type { QueryLogOptions } from "../../storage/system/query-log.ts";
import type { Configuration } from "./node.ts";

function maskFor(rule: string, pattern: string, replacement: string): (text: string) => string {
	try {
		return textReplacer(pattern, replacement);
	} catch (error) {
		const reason = (error as Error).message.replace(/^.*?re2 pattern: /, "");
		throw new DbError(
			"CANNOT_COMPILE_REGEXP",
			`SensitiveDataMasker: cannot compile re2: ${pattern}, error: ${reason}. Look at https://github.com/google/re2/wiki/Syntax for reference.: while adding query masking rule '${rule}'.`,
		);
	}
}

/** `query_masking_rules`: what must not stand in logs and messages. */
export function readMasks(config: Configuration): ((text: string) => string)[] {
	const rules = config.keys("query_masking_rules").filter((key) => key.startsWith("rule"));
	const names = new Set<string>();
	return rules.map((key) => {
		const path = `query_masking_rules.${key}`;
		const name = config.string(`${path}.name`, path);
		if (names.has(name)) {
			throw new DbError("INVALID_CONFIG_PARAMETER", `query_masking_rules configuration contains more than one rule named '${name}'.`);
		}
		names.add(name);
		const pattern = config.string(`${path}.regexp`);
		if (pattern === "") {
			const message = `query_masking_rules configuration, rule '${name}' has no <regexp> node or <regexp> is empty.`;
			throw new DbError("NO_ELEMENTS_IN_CONFIG", message);
		}
		return maskFor(name, encodeUtf8(pattern), encodeUtf8(config.string(`${path}.replace`, "******")));
	});
}

function readStorage(config: Configuration): string {
	const engine = config.get("engine");
	for (const [key, clause] of [
		["partition_by", "PARTITION BY"],
		["ttl", "TTL"],
	]) {
		if (engine === undefined || !config.has(key)) continue;
		throw new DbError(
			"BAD_ARGUMENTS",
			`If 'engine' is specified for system table, ${clause} parameters should be specified directly inside 'engine' and '${key}' setting doesn't make sense`,
		);
	}
	if (engine !== undefined) return encodeUtf8(engine);
	const partitionBy = config.string("partition_by", "to_YYYYMM(event_date)");
	const ttl = config.string("ttl");
	const clauses = [
		"ENGINE = MergeTree",
		partitionBy && `PARTITION BY (${partitionBy})`,
		"ORDER BY (event_date, event_time)",
		ttl && `TTL ${ttl}`,
	];
	return encodeUtf8(clauses.filter(Boolean).join(" "));
}

/** The section `query_log`, without which there is no `system.query_log`. */
export function readQueryLog(config: Configuration): QueryLogOptions | undefined {
	const section = config.section("query_log");
	return (
		section && {
			table: encodeUtf8(section.string("table", "query_log")),
			storage: readStorage(section),
			interval: section.number("flush_interval_milliseconds", 7500),
		}
	);
}
