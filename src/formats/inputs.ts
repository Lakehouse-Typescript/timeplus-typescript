import { registerFormat } from "./registry.ts";
import { findValuesEnd, ValuesInput } from "./values-input.ts";

registerFormat("Values", {
	createInput: (header, settings, params) => new ValuesInput(header, settings, params),
	findRowsEnd: findValuesEnd,
});
