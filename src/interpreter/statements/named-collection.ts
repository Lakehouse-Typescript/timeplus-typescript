import { registerStatement } from "../execute.ts";
import { nothing } from "./common.ts";
import { registerDrop } from "./drop-object.ts";

registerStatement("create_named_collection", async (query, { engine }) => {
	engine.namedCollections.create(query);
	return nothing;
});

registerStatement("alter_named_collection", async (query, { engine }) => {
	engine.namedCollections.alter(query);
	return nothing;
});

// Proton says nothing if there is none, with or without IF EXISTS.
registerDrop("named_collection", async ({ name }, { engine }) => engine.namedCollections.remove(name));
