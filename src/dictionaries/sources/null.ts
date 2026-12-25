import { registerSource } from "./registry.ts";
import { type Blocks, DictionarySource } from "./source.ts";

/** Has no rows. */
class NullSource extends DictionarySource {
	readonly description = "Null";

	async *loadAll(): Blocks {}

	override isModified(): boolean {
		return false;
	}
}

registerSource("null", () => new NullSource());
