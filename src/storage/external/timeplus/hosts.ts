import { expandAddresses, nativePort, parseAddress } from "../../remote/addresses.ts";

const most = 10;

/** The servers of the setting `hosts`, which have `,` or `|` between them. */
export function addressesOf(hosts: string, isSecure: boolean): { host: string; port: number }[] {
	return expandAddresses(hosts, ",", most)
		.flatMap((address) => expandAddresses(address, "|", most))
		.map((address) => parseAddress(address, nativePort(isSecure)));
}
