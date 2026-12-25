import { type ByteString, bytesToString, encodeUtf8, stringToBytes } from "../common/bstr.ts";
import type { FormatServices, RegistryAddress } from "../common/format-services.ts";
import type { Host } from "../connectors/host.ts";
import type { Files } from "./files.ts";
import { checkUrl, HttpError, networkError, type WebAccess } from "./http.ts";
import { normalPath } from "./user-files.ts";

/** In milliseconds. */
const REGISTRY_TIMEOUT = 5000;

export interface FormatPlace {
	/** The folder with schemas. */
	readonly schemaFiles: Files;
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

/** Gives formats the files with schemas, and the web as far as queries may use it. */
export function newFormatServices(place: FormatPlace): FormatServices {
	const { schemaFiles: files } = place;
	const root = files.root === undefined ? "/format_schemas" : normalPath(files.root);
	return {
		schemaFolder: `${root}/`,
		readSchema: (path) => (files.exists(path) && !files.isFolder(path) ? bytesToString(files.read(path)) : undefined),
		writeSchema: (path, text) => files.write(path, stringToBytes(text)),
		askRegistry: (address, path) => askRegistry(address, path, place),
	};
}
