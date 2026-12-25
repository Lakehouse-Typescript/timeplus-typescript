import { DbError } from "../../common/errors.ts";
import type { Host } from "../../connectors/host.ts";
import type { Files } from "../files.ts";
import type { WebAccess } from "../http.ts";
import type { PlaceConfig } from "./config.ts";
import type { Disk } from "./disk.ts";

/** What a new disk can use. */
export interface DiskPlace {
	/** The data folder. */
	readonly files: Files;
	/** The other disks by their names. */
	readonly disks: ReadonlyMap<string, Disk>;
	/** Opens a folder anywhere on the machine. */
	open(path: string): Files;
	/** Opens a folder for copies of what is far away. One that is not named with its whole path is in the data folder. */
	openCache(path: string): Files;
	/** Puts the macros of the server in a text. */
	expand(text: string): string;
	/** Lets disks ask other servers. */
	readonly web?: WebAccess | undefined;
	/** Where keys for services can be, if nobody has written them down for a disk. */
	readonly host?: Host | undefined;
	/** Name of this machine. */
	readonly hostName: string;
	log(level: "warning" | "information", message: string): void;
}

export type DiskMaker = (name: string, config: PlaceConfig, place: DiskPlace) => Disk | Promise<Disk>;

/** The types that statements can name. */
export const statementTypes: ReadonlySet<string> = new Set([
	"local",
	"encrypted",
	"cache",
	"s3",
	"s3_plain",
	"s3_plain_rewritable",
	"web",
	"azure_blob_storage",
	"local_blob_storage",
]);

const makers = new Map<string, DiskMaker>();

/** Adds a type of disks: what `type = …` can say. */
export function registerDiskType(type: string, make: DiskMaker): void {
	makers.set(type, make);
}

/** Makes a disk as its configuration describes it. */
export function makeDisk(name: string, config: PlaceConfig, place: DiskPlace): Disk | Promise<Disk> {
	const type = config.string("type", "local");
	const make = makers.get(type);
	if (!make) throw new DbError("UNKNOWN_ELEMENT_IN_CONFIG", `DiskFactory: the disk '${name}' has unknown disk type: ${type}`);
	return make(name, config, place);
}
