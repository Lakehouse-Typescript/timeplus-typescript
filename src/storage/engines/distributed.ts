import { DbError } from "../../common/errors.ts";
import { registerTableEngine } from "./registry.ts";

/** `Distributed` is known by name only. Proton has no such tables either. */
registerTableEngine("Distributed", {
	features: { settings: true, parallelInsert: true },
	create() {
		throw new DbError("UNSUPPORTED", "Legacy Distributed engine is not supported");
	},
});
