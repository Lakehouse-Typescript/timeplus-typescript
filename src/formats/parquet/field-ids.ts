import { DbError } from "../../common/errors.ts";
import { convertedTypes, REPEATED, type SchemaElement } from "./metadata.ts";

const numberOf16Bits = convertedTypes.indexOf("UINT_16");
/** Tables have no such numbers, only the days of dates. Others see dates in them only if they are called that. */
const asDate = { convertedType: convertedTypes.indexOf("DATE"), logicalType: { date: {} } };

/** Gives the fields of a schema the numbers that a table format knows them by, which Iceberg goes by instead of names. */
export function withFieldIds(schema: readonly SchemaElement[], ids: ReadonlyMap<string, number>): SchemaElement[] {
	const [root, ...elements] = schema;
	let next = 0;
	const numbered: SchemaElement[] = [];
	const walk = (parent: string, isCollection: boolean): void => {
		const element = elements[next++]!;
		const { name = "", childCount = 0, convertedType } = element;
		// What a list or a map has between itself and its values is no field.
		const isWrapper = isCollection && element.repetition === REPEATED;
		const path = isWrapper ? parent : parent && `${parent}.${name}`;
		const own = path || name;
		const fieldId = ids.get(own);
		if (fieldId === undefined) throw new DbError("INCORRECT_DATA", `Column '${own}' has no field id in the Iceberg table schema`);
		numbered.push(isWrapper ? element : { ...element, fieldId, ...(convertedType === numberOf16Bits && asDate) });
		for (let i = 0; i < childCount; i++) walk(own, !isWrapper && convertedType !== undefined);
	};
	while (next < elements.length) walk("", false);
	return [root!, ...numbered];
}
