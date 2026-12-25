import { lookup, reverse } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import type { Network } from "../access/hosts.ts";

/** Asks the machine about names and addresses. */
export const nodeNetwork: Network = {
	resolve: async (name) => (await lookup(name, { all: true })).map(({ address }) => address),
	reverse,
	ownAddresses: () => Object.values(networkInterfaces()).flatMap((all) => all?.map(({ address }) => address) ?? []),
};
