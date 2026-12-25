import type { CreateQuery } from "../parser/ast.ts";
import { cloneNode, formatNode } from "../parser/index.ts";

/** Text of a definition as `SHOW CREATE` and `system.tables` have it. */
export function definitionText(definition: CreateQuery, showUuid: boolean): string {
	const shown = cloneNode(definition);
	if (!showUuid) {
		delete shown.uuid;
		delete shown.toInnerUuid;
	}
	if (shown.input) delete shown.storage?.engine;
	return formatNode(shown, { multiline: true });
}
