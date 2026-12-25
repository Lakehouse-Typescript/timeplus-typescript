import { Block } from "../../common/block.ts";
import { types } from "../../types/index.ts";
import { registerSystemCommand } from "./system.ts";

/** `SYSTEM INSTALL PYTHON PACKAGE`, `SYSTEM UNINSTALL PYTHON PACKAGE` and `SYSTEM LIST PYTHON PACKAGES`. */

registerSystemCommand("INSTALL PYTHON PACKAGE", ({ pythonPackage }, { engine, onEnd }) => {
	return engine.userFunctions.code.packages.install(pythonPackage ?? {}, onEnd);
});

registerSystemCommand("UNINSTALL PYTHON PACKAGE", ({ pythonPackage }, { engine, onEnd }) => {
	return engine.userFunctions.code.packages.uninstall(pythonPackage?.name ?? "", onEnd);
});

registerSystemCommand("LIST PYTHON PACKAGES", async (_, { engine, onEnd }) => {
	const packages = await engine.userFunctions.code.packages.list(onEnd);
	packages.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const columns = { package_name: packages.map(({ name }) => name), version: packages.map(({ version }) => version) };
	return new Block(
		Object.entries(columns).map(([name, texts]) => ({ name, type: types.string, column: types.string.columnOf(texts) })),
		packages.length,
	);
});
