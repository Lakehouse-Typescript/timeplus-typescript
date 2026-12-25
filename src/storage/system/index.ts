import { Block } from "../../common/block.ts";
import { types } from "../../types/index.ts";
import { RowsTable } from "../rows-table.ts";
import { accessTables } from "./access.ts";
import { columnTables } from "./columns.ts";
import { countTables } from "./counts.ts";
import { diskTables } from "./disks.ts";
import { nameTables } from "./names.ts";
import { NumbersTable } from "./numbers.ts";
import { otherTables } from "./others.ts";
import { partTables } from "./parts.ts";
import { runningTables } from "./running.ts";
import { settingTables } from "./settings.ts";
import type { TableMaker } from "./system-table.ts";
import { tableTables } from "./tables.ts";
import { ZerosTable } from "./zeros.ts";

const id = (name: string) => ({ database: "system", name });

function one(): RowsTable {
	const dummy = { name: "dummy", type: types.uint8, column: types.uint8.columnOf([0]) };
	return RowsTable.of(id("one"), new Block([dummy], 1), "SystemOne");
}

/** All tables of the database `system` that the engine makes itself. */
export const systemTables: readonly TableMaker[] = [
	["one", one],
	["numbers", () => new NumbersTable(id("numbers"))],
	["numbers_mt", () => new NumbersTable(id("numbers_mt"), { manyThreads: true })],
	["zeros", () => new ZerosTable(id("zeros"), undefined, false)],
	["zeros_mt", () => new ZerosTable(id("zeros_mt"), undefined, true)],
	...tableTables,
	...columnTables,
	...partTables,
	...settingTables,
	...nameTables,
	...runningTables,
	...countTables,
	...diskTables,
	...accessTables,
	...otherTables,
];
