import type { Block } from "../../common/block.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { appendCompressedBlock, type CompressionCodec, DEFAULT_BLOCK_SIZE } from "../../common/compression/index.ts";
import { type BlockInfo, type ClickHouseTypes, NativeWriter } from "../../formats/index.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import type { Marks } from "./marks.ts";

export interface BlockOutputOptions {
	readonly revision: number;
	/** Absent if blocks are not compressed. */
	readonly codec?: CompressionCodec | undefined;
	readonly settings: FormatSettings;
	readonly removeLowCardinality?: boolean;
	readonly info?: BlockInfo;
	/** Set if the other side is a server of ClickHouse. */
	readonly clickhouse?: ClickHouseTypes;
}

/** Turns blocks into the packets that carry them. */
export class BlockOutput {
	readonly #options: BlockOutputOptions;
	/** What the last packet took, as a guess for the next one. */
	#size = 256;

	constructor(options: BlockOutputOptions) {
		this.#options = options;
	}

	/** The bytes of a packet with a block. The marks are left out if the other side does not know them. */
	packet(type: number, block: Block, name = "", isPlain = false, marks?: Marks): Uint8Array {
		const { revision, codec, settings, removeLowCardinality = false, clickhouse } = this.#options;
		let { info } = this.#options;
		if (info?.marks && marks) info = { ...info, marks };
		const output = new ByteWriter(this.#size);
		output.varUInt(type);
		output.string(name);
		const content = codec && !isPlain ? new ByteWriter(this.#size) : output;
		new NativeWriter(content, revision, settings, removeLowCardinality, clickhouse).write(block, isPlain ? undefined : info);
		if (codec && content !== output) {
			const { bytes, length } = content;
			for (let start = 0; start < length; start += DEFAULT_BLOCK_SIZE) {
				appendCompressedBlock(output, codec, bytes, start, Math.min(length, start + DEFAULT_BLOCK_SIZE));
			}
		}
		this.#size = Math.max(256, Math.ceil(Math.min(content.length, 1 << 24) * 1.05));
		return output.view();
	}
}
