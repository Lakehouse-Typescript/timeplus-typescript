/** Numbers of the native protocol, which both the server and the client need. */

/** The version of the protocol that we speak. */
export const PROTOCOL_REVISION = 54473;

/** Versions that brought something new. Older clients neither send nor expect it. */
export const revisions = {
	clientInfo: 54032,
	timeZone: 54058,
	displayName: 54372,
	versionPatch: 54401,
	columnDefaults: 54410,
	settingsAsStrings: 54429,
	interserverSecret: 54441,
	profileEvents: 54451,
	profileEventsInInsert: 54456,
	addendum: 54458,
	parameters: 54459,
	timeInProgress: 54460,
	interserverNonce: 54473,
} as const;

/** What a client sends. */
export const ClientPacket = {
	hello: 0,
	query: 1,
	data: 2,
	cancel: 3,
	ping: 4,
	tablesStatusRequest: 5,
	keepAlive: 6,
	scalar: 7,
	ignoredPartUuids: 8,
	readTaskResponse: 9,
	mergeTreeReadTaskResponse: 10,
} as const;

/** What a server sends. */
export const ServerPacket = {
	hello: 0,
	data: 1,
	exception: 2,
	progress: 3,
	pong: 4,
	endOfStream: 5,
	profileInfo: 6,
	totals: 7,
	extremes: 8,
	tablesStatusResponse: 9,
	log: 10,
	tableColumns: 11,
	partUuids: 12,
	readTaskRequest: 13,
	profileEvents: 14,
	mergeTreeAllRangesAnnouncement: 15,
	mergeTreeReadTaskRequest: 16,
} as const;

const serverPacketNames = [
	"Hello",
	"Data",
	"Exception",
	"Progress",
	"Pong",
	"EndOfStream",
	"ProfileInfo",
	"Totals",
	"Extremes",
	"TablesStatusResponse",
	"Log",
	"TableColumns",
	"PartUUIDs",
	"ReadTaskRequest",
	"ProfileEvents",
	"MergeTreeAllRangesAnnouncement",
	"MergeTreeReadTaskRequest",
];

export const serverPacketName = (packet: number): string => serverPacketNames[packet] ?? "Unknown packet";

/** The user name of servers that ask in the name of others. */
export const INTERSERVER_USER = " INTERSERVER SECRET ";
