import { DbError } from "../../common/errors.ts";
import { quoteString } from "../../parser/quoting.ts";

/** Where an object is. The name of its bucket is either in the name of the host or at the start of the path. */
export interface S3Location {
	/** Such as `https://s3.eu-west-1.amazonaws.com`, without the bucket. */
	readonly endpoint: string;
	readonly bucket: string;
	/** A byte string, not encoded. */
	readonly key: string;
	readonly isVirtualHosted: boolean;
	readonly versionId?: string | undefined;
	/** The kind of the service in messages. */
	readonly storageName: string;
}

const shortForms: Readonly<Record<string, (bucket: string) => string>> = {
	s3: (bucket) => `https://${bucket}.${bucket.endsWith("--table-s3") ? "s3tables" : "s3"}.amazonaws.com`,
	gs: (bucket) => `https://storage.googleapis.com/${bucket}`,
	gcs: (bucket) => `https://storage.googleapis.com/${bucket}`,
	oss: (bucket) => `https://${bucket}.oss.aliyuncs.com`,
};

const signedNames = /^(versionId|AWSAccessKeyId|Signature|Expires|GoogleAccessId|X-Amz-.*|X-Goog-.*)$/;
const privateLink = /^bucket\.vpce-([a-z0-9\-.]+)\.vpce\.amazonaws\.com(:\d{1,5})?$/;
const virtualHosted = /^(.+)\.(s3express[-a-z0-9]+|s3tables|s3|cos|obs|oss-data-acc|oss|eos)([.-][a-z0-9\-.:]+)$/;

const decode = (text: string): string =>
	text.replace(/%([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)));

const wrong = (message: string): never => {
	throw new DbError("BAD_ARGUMENTS", message);
};

function check(bucket: string, key: string, url: string): void {
	if (bucket.length < 3 || bucket.length > 63) {
		wrong(`Bucket name length is out of bounds in virtual hosted style S3 URI: ${quoteString(bucket)} (${url})`);
	}
	if (key === "/" || key.includes("//")) wrong(`Invalid S3 key: ${quoteString(key)} (${url})`);
}

/** Takes the address of an object apart. What stands behind `?` belongs to the key, unless it is a version or a signature. */
export function parseS3Url(text: string): S3Location {
	const parts = /^(?:([a-z][a-z0-9+.-]*):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?/is.exec(text)!;
	const [, givenScheme = "", givenHost = "", givenPath = "", query] = parts;
	const names = (query ?? "").split("&").map((part) => part.split("=", 1)[0]!);
	const isInKey = query !== undefined && !names.some((name) => signedNames.test(decode(name)));
	const short = shortForms[givenScheme.toLowerCase()]?.(givenHost.toLowerCase());
	const [, scheme = "", authority = "", start = ""] = short
		? /^(\w+):\/\/([^/]*)(.*)$/.exec(short)!
		: ["", givenScheme.toLowerCase(), givenHost.slice(givenHost.lastIndexOf("@") + 1).toLowerCase(), ""];
	const path = decode(start + givenPath) + (isInKey ? `?${decode(query)}` : "");
	const url = `${scheme}://${authority}${path}`;
	if (authority === "") wrong("Host is empty in S3 URI.");
	const version = (query ?? "").split("&").find((part) => part.startsWith("versionId="));
	const versionId = (!isInKey && version && decode(version.slice("versionId=".length))) || undefined;

	const hosted = privateLink.test(authority) ? undefined : virtualHosted.exec(authority);
	if (hosted) {
		const [, long = "", name = "", rest = ""] = hosted;
		const bucket = name === "oss-data-acc" ? long.replace(/\..*$/, "") : long;
		const endpoint = `${scheme}://${name === "oss-data-acc" ? authority.slice(bucket.length + 1) : name + rest}`;
		const key = path.slice(1);
		check(bucket, key, url);
		return { endpoint, bucket, key, isVirtualHosted: true, versionId, storageName: name === "cos" ? "COSN" : name.toUpperCase() };
	}
	const [, bucket = "", key = ""] = /^\/([^/]*)(?:\/?(.*))/s.exec(path) ?? ["", "default", path.slice(1)];
	check(bucket, key, url);
	return { endpoint: `${scheme}://${authority}`, bucket, key, isVirtualHosted: false, versionId, storageName: "S3" };
}

/** The region in the name of a host of Amazon, or nothing if the name does not say it. */
export function regionOf(endpoint: string): string | undefined {
	return /(?:^|\.|\/)s3(?:express-[a-z0-9-]+)?[.-](?:dualstack\.)?([a-z]{2}(?:-[a-z]+)+-\d+)\.(?:vpce\.)?amazonaws\.com/.exec(
		endpoint,
	)?.[1];
}
