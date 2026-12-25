import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { columnsOf } from "../../interpreter/table-reading.ts";
import type { AlterCommand } from "../../parser/ast.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { alterName } from "../alter-commands.ts";
import { checkNoViews } from "../dependent-views.ts";
import { readFromStorage } from "../rows-table.ts";
import { type ReadRequest, type Sink, Table, type TableFeatures } from "../table.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { registerTableEngine } from "./registry.ts";

const alterable = new Set<AlterCommand["kind"]>([
	"add_column",
	"modify_column",
	"drop_column",
	"clear_column",
	"comment_column",
	"modify_comment",
]);

/** Forgets everything that is written to it. Materialized views still see it. */
export class NullTable extends Table {
	readonly engine = "Null";

	override get features(): TableFeatures {
		return { subcolumns: true, trivialCount: true, insertBlocks: "as they come" };
	}

	override read({ columns }: ReadRequest): PlanStep {
		return readFromStorage(this.engine, columnsOf(this, columns), [], { processor: "NullSource" });
	}

	override write(): Sink {
		const header = this.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
		return { header, write() {}, finish() {}, abort() {} };
	}

	override totalRows(): number {
		return 0;
	}

	override totalBytes(): number {
		return 0;
	}

	override truncate(): void {}

	override async checkAlter(commands: readonly AlterCommand[], context: QueryContext): Promise<void> {
		this.allowOnly(commands, ({ kind }) => alterable.has(kind));
		for (const command of commands) if (command.kind === "drop_column") await checkNoViews(this, alterName(command.name), context);
	}
}

registerTableEngine("Null", {
	features: { parallelInsert: true },
	create({ id, args, ...rest }) {
		if (args.length > 0) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Engine Null doesn't support any arguments (${args.length} given)`);
		}
		return new NullTable(id, plainMetadata(rest));
	},
});
