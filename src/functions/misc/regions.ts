/** Functions over the tree of regions that a server can load from the files its configuration names. There are no such files here. */
import { DbError } from "../../common/errors.ts";
import { register } from "../core/define.ts";

const names = "city area district country continent top_continent population name".split(" ").map((what) => `region_to_${what}`);

function notLoaded(): never {
	throw new DbError("DICTIONARIES_WAS_NOT_LOADED", "Embedded dictionaries were not loaded. You need to check configuration file.");
}

for (const name of [...names, "region_in", "region_hierarchy"]) register({ name, returnType: notLoaded, execute: notLoaded });
