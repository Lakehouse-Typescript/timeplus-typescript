import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { Expression } from "../../parser/ast.ts";
import type { ColumnsDescription } from "../columns.ts";
import { TableDescriber } from "../describe.ts";
import "../external/python/stream.ts";
import "../external/http/table.ts";
import "../external/iceberg/table.ts";
import "../external/kafka/table.ts";
import "../external/log.ts";
import "../external/nats/table.ts";
import "../external/pulsar/table.ts";
import "../external/timeplus/table.ts";
import { streamSettings } from "../external/settings.ts";
import { type ExternalStream, externalStreamType } from "../external/stream.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { registerTableEngine } from "./registry.ts";

/** `SETTINGS type = '…'` says what kind of stream it is. The kinds are in the folder `external`. */

/** Goes on at once if there is nothing to wait for: some streams of the engine itself are made when they are looked for. */
const whenDone = <T, R>(value: T | Promise<T>, next: (value: T) => R | Promise<R>): R | Promise<R> =>
	value instanceof Promise ? value.then(next) : next(value);

function checkSharding([expression]: readonly Expression[], columns: ColumnsDescription, context: QueryContext): void {
	if (!expression) return;
	const types = new TableDescriber(columns, context).key(expression)?.types ?? [];
	if (types.length !== 1) throw new DbError("INCORRECT_NUMBER_OF_COLUMNS", "Sharding expression must return exactly one column");
	const [type] = types;
	if (/^(u?int|date|datetime|ipv4|enum|bool)/.test(type!.id)) return;
	throw new DbError("TYPE_MISMATCH", `Sharding expression has type ${type!.name}, but should be one of integer type`);
}

registerTableEngine("ExternalStream", {
	features: { settings: true, sortOrder: true, schemaInference: true },
	create(given) {
		const { storage, context, args } = given;
		checkSharding(args, given.columns, context);
		if (!storage?.settings) throw new DbError("BAD_ARGUMENTS", "External stream requires correct settings setup");
		const settings = streamSettings(storage.settings, context);
		const name = settings.string("type");
		const type = externalStreamType(name, context);
		const make = (columns: ColumnsDescription): ExternalStream | Promise<ExternalStream> => {
			const { partitionBy } = storage;
			const metadata = {
				...plainMetadata({ ...given, columns }),
				...(partitionBy && { partitionKey: new TableDescriber(columns, context).key(partitionBy) }),
			};
			if (name === "") throw new DbError("BAD_ARGUMENTS", "External stream type is required in settings");
			if (!type) throw new DbError("NOT_IMPLEMENTED", `Unknown external stream type: ${name}`);
			return whenDone(type.create({ ...given, columns, metadata, settings }), (stream) => {
				return whenDone(given.attach ? undefined : stream.validate(context), () => stream);
			});
		};
		if (given.columns.size > 0 || type?.findsColumns) return make(given.columns);
		if (type?.inferColumns) return type.inferColumns(settings, context).then(make);
		throw new DbError("INCORRECT_QUERY", `Incorrect CREATE query: required list of column descriptions: stream_type=${name}`);
	},
});
