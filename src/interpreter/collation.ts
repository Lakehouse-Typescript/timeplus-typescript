import { decodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import type { Collator } from "../processors/descriptions.ts";

const known = new Map<string, Collator>();

function findLocale(name: string): string | undefined {
	try {
		return Intl.Collator.supportedLocalesOf(name.replaceAll("_", "-"))[0];
	} catch {
		return undefined;
	}
}

/** Compares strings by the rules of a language, given by a name such as `en` or `de_AT` in any case. */
export function getCollator(name: string): Collator {
	const locale = name.toLowerCase();
	let collator = known.get(locale);
	if (!collator) {
		const found = findLocale(locale);
		if (!found) throw new DbError("UNSUPPORTED_COLLATION_LOCALE", `Unsupported collation locale: ${locale}`);
		const { compare } = new Intl.Collator(found);
		collator = { locale, compare: (a, b) => compare(decodeUtf8(a), decodeUtf8(b)) };
		known.set(locale, collator);
	}
	return collator;
}
