import { ArrowFileInput, ArrowSchemaReader, ArrowStreamInput } from "./arrow/input.ts";
import { ArrowOutput } from "./arrow/output.ts";
import { AvroSchemaReader, ConfluentSchemaReader, createAvroInput, createConfluentInput } from "./avro/input.ts";
import { parseSchema } from "./avro/schema.ts";
import { createAvroOutput, prepareAvroOutput } from "./avro/schema-output.ts";
import { OrcInput, OrcSchemaReader } from "./orc/input.ts";
import { OrcOutput } from "./orc/output.ts";
import { ParquetInput, ParquetSchemaReader } from "./parquet/input.ts";
import { ParquetOutput } from "./parquet/output.ts";
import { createProtobufInput, createProtobufListInput, createProtobufSingleInput, ProtobufSchemaReader } from "./protobuf/input.ts";
import { createProtobufListOutput, createProtobufOutput, createProtobufSingleOutput } from "./protobuf/output.ts";
import { checkProtobufSchema } from "./protobuf/schemas.ts";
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

registerFormat("Arrow", {
	createOutput: (header, settings) => new ArrowOutput(header, settings, false),
	canAppend: never,
	createInput: (header, settings, params) => new ArrowFileInput(header, settings, params),
	createSchemaReader: (settings) => new ArrowSchemaReader(settings, false),
	canReadSomeColumns: () => true,
});

registerFormat("ArrowStream", {
	createOutput: (header, settings) => new ArrowOutput(header, settings, true),
	canAppend: never,
	createInput: (header, settings, params) => new ArrowStreamInput(header, settings, params),
	createSchemaReader: (settings) => new ArrowSchemaReader(settings, true),
});

registerFormat("ORC", {
	createOutput: (header, settings) => new OrcOutput(header, settings),
	canAppend: never,
	createInput: (header, settings, params) => new OrcInput(header, settings, params),
	createSchemaReader: (settings) => new OrcSchemaReader(settings),
	canReadSomeColumns: () => true,
});

registerFormat("Avro", {
	createOutput: createAvroOutput,
	prepareOutput: prepareAvroOutput,
	canAppend: never,
	createInput: createAvroInput,
	createSchemaReader: (settings) => new AvroSchemaReader(settings),
	hasFixedColumns: true,
	canReadSomeColumns: () => true,
	checkSchema: parseSchema,
});

registerFormat("AvroConfluent", {
	createInput: createConfluentInput,
	createSchemaReader: (settings) => new ConfluentSchemaReader(settings),
	canReadSomeColumns: () => true,
});

registerFormat("Protobuf", {
	createOutput: createProtobufOutput,
	createInput: createProtobufInput,
	createSchemaReader: (settings) => new ProtobufSchemaReader(settings, false),
	hasFixedColumns: true,
	canReadSomeColumns: () => true,
	checkSchema: checkProtobufSchema,
});

registerFormat("ProtobufSingle", {
	createOutput: createProtobufSingleOutput,
	createInput: createProtobufSingleInput,
	createSchemaReader: (settings) => new ProtobufSchemaReader(settings, false),
	hasFixedColumns: true,
	canReadSomeColumns: () => true,
});

registerFormat("ProtobufList", {
	createOutput: createProtobufListOutput,
	createInput: createProtobufListInput,
	createSchemaReader: (settings) => new ProtobufSchemaReader(settings, true),
	hasFixedColumns: true,
	canReadSomeColumns: () => true,
});
