/**
 * Compares the tables of `system` with those of a real Proton: their columns, what SHOW CREATE says and, where it is the same for every
 * server, their rows. PROTON_URL=http://localhost:3218 node conformance/system-tables.ts [table …]
 */
import { decodeUtf8 } from "../src/common/bstr.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";

async function here(sql: string): Promise<string> {
	try {
		return new TextDecoder().decode(await runLocally(sql, "TabSeparated"));
	} catch (error) {
		return decodeUtf8(String((error as Error).message));
	}
}
const there = async (sql: string): Promise<string> => (await reference(sql, "TabSeparated")).text;

/** Queries whose rows do not depend on where the server runs. */
const contents: Readonly<Record<string, string>> = {
	settings: "SELECT * FROM system.settings WHERE name NOT IN ('query_resource_group', 'query_mode')",
	stream_settings: "SELECT * FROM system.stream_settings",
	server_settings: "SELECT * FROM system.server_settings",
	functions: "SELECT * FROM system.functions ORDER BY name",
	formats: "SELECT * FROM system.formats ORDER BY name",
	table_engines: "SELECT * FROM system.table_engines",
	table_functions: "SELECT * FROM system.table_functions ORDER BY name",
	aggregate_function_combinators: "SELECT * FROM system.aggregate_function_combinators ORDER BY name",
	data_type_families: "SELECT * FROM system.data_type_families ORDER BY name",
	time_zones: "SELECT * FROM system.time_zones",
	contributors: "SELECT * FROM system.contributors",
	collations: "SELECT * FROM system.collations",
	licenses: "SELECT library_name, license_type, license_path FROM system.licenses",
	events: "SELECT event, description FROM system.events SETTINGS system_events_show_zero_values = 1",
	metrics: "SELECT metric, description FROM system.metrics",
	privileges: "SELECT * FROM system.privileges",
	users: "SELECT * EXCEPT id FROM system.users ORDER BY name",
	roles: "SELECT * EXCEPT id FROM system.roles",
	grants: "SELECT * FROM system.grants ORDER BY user_name",
	quotas: "SELECT * EXCEPT id FROM system.quotas",
	quota_limits: "SELECT * FROM system.quota_limits",
	row_policies: "SELECT * EXCEPT id FROM system.row_policies",
	settings_profiles: "SELECT * EXCEPT id FROM system.settings_profiles",
	settings_profile_elements: "SELECT * FROM system.settings_profile_elements",
};

function showDifferences(what: string, ours: string, theirs: string): boolean {
	if (ours === theirs) return false;
	const [mine, others] = [ours.split("\n"), theirs.split("\n")];
	const [left, right] = [new Set(mine), new Set(others)];
	const only = [
		...mine.filter((line) => !right.has(line)).map((line) => `  - ${line}`),
		...others.filter((line) => !left.has(line)).map((line) => `  + ${line}`),
	];
	console.log(`${what}: ${only.length === 0 ? "the order differs" : `${only.length} lines differ`}`);
	for (const line of only.slice(0, Number(process.env.LINES ?? 6))) console.log(line.slice(0, 240));
	return true;
}

const listOfTables = "SELECT name FROM system.tables WHERE database = 'system' ORDER BY name";
let tables = process.argv.slice(2);
let different = 0;
if (tables.length === 0) {
	const [ours, theirs] = [await here(listOfTables), await there(listOfTables)];
	different += Number(showDifferences("list of tables", ours, theirs));
	const known = new Set(ours.split("\n"));
	tables = theirs.split("\n").filter((name) => name !== "" && known.has(name));
}
let checked = 0;
for (const table of tables) {
	const queries = [`DESCRIBE STREAM system.${table}`, `SHOW CREATE STREAM system.${table}`];
	if (contents[table]) queries.push(contents[table]);
	for (const query of queries) {
		checked++;
		different += Number(showDifferences(query, await here(query), await there(query)));
	}
}
console.log(`${checked} answers for ${tables.length} tables, ${different} differ`);
process.exit(0);
