import { DbError } from "../../../common/errors.ts";
import { expandAddresses } from "../../remote/addresses.ts";

/** The servers of `host:port`, with a pattern or `|` for several of them. */
export function databaseAddresses(text: string, most: number, defaultPort: number): { host: string; port: number }[] {
	return expandAddresses(text, "|", most).map((address) => {
		const colon = address.lastIndexOf(":");
		if (colon < 0) return { host: address, port: defaultPort };
		const port = Number(address.slice(colon + 1));
		if (!Number.isInteger(port) || port < 0 || port > 65535) throw new DbError("BAD_ARGUMENTS", `Wrong port in ${address}`);
		return { host: address.slice(0, colon), port };
	});
}
