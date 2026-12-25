import { randomUuid } from "../../common/uuid.ts";
import type { Operator } from "../../processors/operator.ts";
import type { OpenFile } from "../../storage/files.ts";
import type { MakeTape } from "./record-log.ts";

/** The files with the states of an operator that are not in memory. */
export class StateFiles {
	/** Its query says where the files are. */
	owner: Operator | undefined;
	readonly #open = new Set<OpenFile>();

	constructor(owner?: Operator) {
		this.owner = owner;
	}

	/** Makes a file, which has no name any more, so that nothing of it is left when the program ends. */
	readonly open: MakeTape = () => {
		const files = this.owner?.pace?.stateFiles;
		if (!files) return undefined;
		const name = randomUuid();
		const file = files.open(name, "write");
		files.remove(name);
		this.#open.add(file);
		return {
			append: (bytes) => file.append(bytes),
			read: (offset, length) => file.read(offset, length),
			close: () => {
				if (this.#open.delete(file)) file.close();
			},
		};
	};

	close(): void {
		for (const file of this.#open) file.close();
		this.#open.clear();
	}
}
