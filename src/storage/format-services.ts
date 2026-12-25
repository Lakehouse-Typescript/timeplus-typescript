import { type ByteString, bytesToString, encodeUtf8, stringToBytes } from "../common/bstr.ts";
import type { FormatServices, RegistryAddress } from "../common/format-services.ts";
import type { Host } from "../connectors/host.ts";
import type { Files } from "./files.ts";
import { checkUrl, HttpError, networkError, type WebAccess } from "./http.ts";
import { normalPath } from "./user-files.ts";

/** Name of the folder beside the data in which the files with schemas are. */
export const SCHEMA_FOLDER = "format_schemas";
/** In milliseconds. */
const REGISTRY_TIMEOUT = 5000;

export interface FormatPlace {
	readonly files: Files;
	readonly web: WebAccess | undefined;
	readonly host: Host | undefined;
}

/** Certificates come from files of the machine. */
function fetchFor(address: RegistryAddress, web: WebAccess, host: Host | undefined): typeof fetch {
	const { privateKeyFile, certificateFile, authorityLocation, skipsCertificateCheck } = address;
	if (!host || !(privateKeyFile || certificateFile || authorityLocation || skipsCertificateCheck)) return web.fetch;
	const read = (path: string): string | undefined => (path === "" ? undefined : bytesToString(host.files.read(path)));
	return host.fetchWith({
		key: read(privateKeyFile),
		certificate: read(certificateFile),
		ca: read(authorityLocation),
		verifies: !skipsCertificateCheck,
	});
}

async function askRegistry(address: RegistryAddress, path: string, { web, host }: FormatPlace): Promise<ByteString> {
	const url = new URL(path, address.url);
	const access = checkUrl(web, url.href);
	const { credentials } = address;
	try {
		const response = await fetchFor(
			address,
			access,
			host,
		)(url.href, {
			headers:
				credentials === ""
					? {}
					: { Authorization: `Basic ${btoa(encodeUtf8(credentials.includes(":") ? credentials : `${credentials}:`))}` },
			redirect: "manual",
			signal: AbortSignal.timeout(REGISTRY_TIMEOUT),
		});
		const body = new Uint8Array(await response.arrayBuffer());
		if (!response.ok) throw new HttpError(url.pathname + url.search, response, body);
		return bytesToString(body);
	} catch (error) {
		throw networkError(error, url.href);
	}
}

/** Gives formats the files with schemas that are beside the data, and the web as far as queries may use it. */
export function newFormatServices(place: FormatPlace): FormatServices {
	const { files } = place;
	const root = files.root === undefined ? "" : normalPath(files.root);
	return {
		schemaFolder: `${root}/${SCHEMA_FOLDER}/`,
		readSchema: (path) => {
			const full = `${SCHEMA_FOLDER}/${path}`;
			return files.exists(full) && !files.isFolder(full) ? bytesToString(files.read(full)) : undefined;
		},
		writeSchema: (path, text) => files.write(`${SCHEMA_FOLDER}/${path}`, stringToBytes(text)),
		askRegistry: (address, path) => askRegistry(address, path, place),
	};
}
