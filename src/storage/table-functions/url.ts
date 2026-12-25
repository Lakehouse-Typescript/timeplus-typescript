import { decodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { cloneNode } from "../../parser/index.ts";
import { ColumnsDescription } from "../columns.ts";
import { takeHeaders, UrlTable, urlFromCollection } from "../engines/url.ts";
import { columnsFromText } from "../make-columns.ts";
import { metadataOf } from "../rows-table.ts";
import { readFileArguments } from "./file.ts";
import { registerTableFunctions } from "./registry.ts";
import { functionId } from "./simple.ts";

registerTableFunctions({
	name: "url",
	async execute(call, context, place) {
		const args = call.args.map(cloneNode);
		const id = functionId(call);
		const configuration = await urlFromCollection(args, context);
		if (configuration) {
			const { format, compression, structure } = configuration;
			const columns = structure === "auto" ? new ColumnsDescription([]) : await columnsFromText(structure, context);
			return UrlTable.open(id, metadataOf(columns), configuration, { name: format, compression }, context);
		}
		if (args.length === 0) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function 'url' requires at least 1 argument");
		const headers = await takeHeaders(args, context);
		const { name, format, columns } = await readFileArguments({ ...call, args }, context, place);
		return UrlTable.open(id, metadataOf(columns), { url: decodeUtf8(name), headers, method: "" }, format, context);
	},
});
