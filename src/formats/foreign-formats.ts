import { ParquetInput, ParquetSchemaReader } from "./parquet/input.ts";
import { ParquetOutput } from "./parquet/output.ts";
import { registerFormat } from "./registry.ts";

/** Binary formats that other systems have made. */

/** Files that end with a description of all that is in them; nothing can stand behind them. */
const never = (): boolean => false;

registerFormat("Parquet", {
	createOutput: (header, settings) => new ParquetOutput(header, settings),
	canAppend: never,
	createInput: (header, settings, params) => new ParquetInput(header, settings, params),
	createSchemaReader: (settings) => new ParquetSchemaReader(settings),
	canReadSomeColumns: () => true,
});
