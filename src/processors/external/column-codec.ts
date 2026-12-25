import type { Column } from "../../columns/index.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { Settings } from "../../common/settings.ts";
import { formatSettingsFrom } from "../../serialization/format-settings.ts";
import { type FormatSettings, getSerialization } from "../../serialization/index.ts";
import type { DataType } from "../../types/index.ts";

/** Writes columns to temporary files and reads them again. The bytes of each column are those of the format `Native`. */
export class ColumnCodec {
	readonly #serializations;
	readonly #format: FormatSettings = formatSettingsFrom(new Settings());

	constructor(types: readonly DataType[]) {
		this.#serializations = types.map(getSerialization);
	}

	write(output: ByteWriter, columns: readonly Column[], start: number, end: number): void {
		const options = { stream: () => output, format: this.#format, native: true, dictionaryLimit: 0 };
		for (const [i, serialization] of this.#serializations.entries()) {
			const column = columns[i]!;
			const state = serialization.writePrefix(column, [], options);
			serialization.writeBulk(column, start, end, [], options, state);
			serialization.writeSuffix([], options, state);
		}
	}

	read(input: ByteReader, rows: number): Column[] {
		const options = { stream: () => input, format: this.#format, native: true };
		return this.#serializations.map((serialization) => {
			const state = serialization.readPrefix([], options);
			return serialization.readBulk(rows, [], options, state);
		});
	}
}
