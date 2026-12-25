import { type Column, ColumnArray, ColumnVector } from "../../../columns/index.ts";
import type { NameAndType } from "../../../common/block.ts";
import type { PulsarMessage } from "../../../connectors/pulsar/messages.ts";
import { type DataType, parseType } from "../../../types/index.ts";
import { headersFact, messageFacts, messageHeaders, messageKey, messageTime, textFact, wholeNumbers } from "../facts.ts";

/** Columns that say something about messages of Pulsar. */

export const pulsarFacts: readonly NameAndType[] = [...messageFacts, { name: "_pulsar_message_id", type: parseType("array(int64)") }];

type Messages = readonly PulsarMessage[];

/** Four numbers for each message: ledger, entry, partition, and the place in the batch. */
function messageIds(messages: Messages): Column {
	const numbers = new BigInt64Array(4 * messages.length);
	const offsets = new Uint32Array(messages.length + 1);
	for (const [i, { id }] of messages.entries()) {
		numbers[4 * i] = id.ledger;
		numbers[4 * i + 1] = id.entry;
		numbers[4 * i + 2] = BigInt(id.partition);
		numbers[4 * i + 3] = BigInt(id.batchIndex);
		offsets[i + 1] = 4 * (i + 1);
	}
	return new ColumnArray(offsets, new ColumnVector("i64", numbers));
}

const facts: Readonly<Record<string, (messages: Messages, type: DataType) => Column>> = {
	_tp_append_time: (messages) => wholeNumbers(messages.map(({ publishTime }) => publishTime)),
	[messageTime]: (messages) => wholeNumbers(messages.map(({ eventTime, publishTime }) => eventTime || publishTime)),
	_tp_process_time: ({ length }) => wholeNumbers(new Float64Array(length).fill(Date.now())),
	_tp_shard: (messages) =>
		new ColumnVector(
			"i32",
			Int32Array.from(messages, ({ id }) => id.partition),
		),
	_tp_sn: (messages) => wholeNumbers(messages.map(({ index }) => index)),
	[messageKey]: (messages, type) => {
		return textFact(
			type,
			messages.map(({ key }) => key ?? ""),
		);
	},
	[messageHeaders]: (messages, type) => {
		return headersFact(
			type,
			messages.map(({ properties }) => properties),
		);
	},
	_pulsar_message_id: messageIds,
};

export const factColumn = ({ name, type }: NameAndType, messages: Messages): Column => facts[name]!(messages, type);
