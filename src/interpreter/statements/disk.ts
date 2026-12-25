import { registerStatement } from "../execute.ts";
import { registerStoredObjects } from "../stored-objects.ts";
import { nothing } from "./common.ts";
import { registerDrop } from "./drop-object.ts";

registerStatement("create_disk", async (query, { engine }) => {
	await engine.disks.createDisk(query);
	return nothing;
});

registerStatement("create_storage_policy", async (query, { engine }) => {
	await engine.disks.createPolicy(query);
	return nothing;
});

registerDrop("disk", async ({ name, ifExists }, { engine }) => engine.disks.dropDisk(name, ifExists === true));

registerDrop("storage_policy", async ({ name }, { engine }) => engine.disks.dropPolicy(name));

registerStoredObjects("disk", ({ engine }) =>
	engine.disks.all.flatMap((disk) => {
		const statement = engine.disks.statementOf(disk);
		return statement === undefined ? [] : [{ name: disk.name, type: "", statement }];
	}),
);
