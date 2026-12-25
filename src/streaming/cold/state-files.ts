import type { Operator } from "../../processors/operator.ts";
import type { TemporaryData, UnnamedFile } from "../../storage/temporary-data.ts";
import type { MakeTape } from "./record-log.ts";

/** The files with the states of an operator that are not in memory. */
export class StateFiles {
	readonly #purpose: Parameters<NonNullable<NonNullable<Operator["pace"]>["temporaryData"]>>[0];
	/** Its query says where the files are. */
	owner: Operator | undefined;
	#data: TemporaryData | undefined;

	constructor(purpose: "Aggregation" | "Join", owner?: Operator) {
		this.#purpose = purpose;
		this.owner = owner;
	}

	readonly open: MakeTape = (bytes): UnnamedFile | undefined => {
		this.#data ??= this.owner?.pace?.temporaryData?.(this.#purpose);
		return this.#data?.open(bytes);
	};

	close(): void {
		this.#data?.close();
	}
}
