import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { canReadBack, readRows, rowsText, settingsOf, textForms } from "../../conformance/text-forms.ts";
import { blocksFrom } from "../../conformance/write-locally.ts";
import { concatColumns } from "../../src/columns/index.ts";
import { bytesToString, stringToBytes } from "../../src/common/bstr.ts";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { Settings } from "../../src/common/settings.ts";
import { encodeNative, formatSettingsFrom } from "../../src/formats/index.ts";
import { getSerialization } from "../../src/serialization/index.ts";

const usual = formatSettingsFrom(new Settings());

// Made by `node conformance/formats-values.ts --save=test/serialization/values.jsonl` with the answers of a real Proton.
const lines = readFileSync(new URL("values.jsonl", import.meta.url), "utf8")
	.trimEnd()
	.split("\n");
for (const line of lines) {
	const [name, native, binary, ...texts] = JSON.parse(line) as string[];
	test(`values of ${name} as in Proton`, () => {
		const nativeBytes = Buffer.from(native!, "base64");
		const binaryText = bytesToString(Buffer.from(binary!, "base64"));
		const blocks = blocksFrom(nativeBytes);
		assert.equal(bytesToString(encodeNative(blocks)), bytesToString(nativeBytes), "Native");
		const { type } = blocks[0]!.columns[0]!;
		const column = concatColumns(blocks.map((block) => block.columns[0]!.column));
		const serialization = getSerialization(type);

		const written = new ByteWriter();
		for (let row = 0; row < column.size; row++) serialization.writeBinary(column, row, written, usual);
		assert.equal(written.toString(), binaryText, "RowBinary");
		const input = new ByteReader(stringToBytes(binaryText));
		const builder = type.builder();
		while (!input.atEnd) serialization.readBinary(input, builder, usual);
		assert.equal(rowsText(type, builder.finish(), usual, textForms[0]!), rowsText(type, column, usual, textForms[0]!), "RowBinary read");

		textForms.forEach((form, i) => {
			const settings = settingsOf(form);
			const text = texts[i]!;
			assert.equal(rowsText(type, column, settings, form), text, form.format);
			if (!canReadBack(name!, form)) return;
			const again = readRows(type, stringToBytes(text), column.size, settings, form);
			assert.equal(rowsText(type, again, settings, form), text, `${form.format} read`);
		});
	});
}
