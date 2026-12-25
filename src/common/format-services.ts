import type { ByteString } from "./bstr.ts";

/** How a server of schemas for messages is reached. */
export interface RegistryAddress {
	/** Ends with a slash. */
	readonly url: string;
	/** `name:password`, or empty. */
	readonly credentials: string;
	/** Files with the key, the certificate and the authorities of the client; empty if there are none. */
	readonly privateKeyFile: string;
	readonly certificateFile: string;
	readonly authorityLocation: string;
	readonly skipsCertificateCheck: boolean;
}

/** What formats need from outside: files and servers with schemas. */
export interface FormatServices {
	/** Absolute path of the folder for schemas, with a slash at the end. */
	readonly schemaFolder: ByteString;
	/** Files outside of the folder may be used too, as programs do that a user runs. They have absolute paths then. */
	readonly anywhere?: boolean;
	/** Reads a file by its path in the folder; nothing if it is not there. */
	readSchema(path: ByteString): ByteString | undefined;
	/** Writes such a file. */
	writeSchema(path: ByteString, text: ByteString): void;
	/** Asks a server of schemas; `path` comes behind its URL. */
	askRegistry(address: RegistryAddress, path: string): Promise<ByteString>;
}
