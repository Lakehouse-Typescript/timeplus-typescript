import type { ByteWriter } from "../../common/bytes.ts";
import type { ByteInput } from "./byte-input.ts";

/** Who asks a query, as it is told along with the query. All texts are byte strings. */
export interface WireClientInfo {
	/** 0: nothing is said, 1: the query of a client, 2: a part of a query that another server runs. */
	queryKind: 0 | 1 | 2;
	initialUser: string;
	initialQueryId: string;
	initialAddress: string;
	/** Microseconds since 1970. */
	initialStart: bigint;
	/** 1: native protocol, 2: HTTP. */
	interface: number;
	osUser: string;
	hostName: string;
	clientName: string;
	version: [major: number, minor: number, patch: number];
	revision: number;
	httpMethod: number;
	httpUserAgent: string;
	forwardedFor: string;
	httpReferer: string;
	quotaKey: string;
	distributedDepth: number;
}

export function emptyClientInfo(): WireClientInfo {
	return {
		queryKind: 0,
		initialUser: "",
		initialQueryId: "",
		initialAddress: "0.0.0.0:0",
		initialStart: 0n,
		interface: 1,
		osUser: "",
		hostName: "",
		clientName: "",
		version: [0, 0, 0],
		revision: 0,
		httpMethod: 0,
		httpUserAgent: "",
		forwardedFor: "",
		httpReferer: "",
		quotaKey: "",
		distributedDepth: 0,
	};
}

export function writeClientInfo(output: ByteWriter, info: WireClientInfo): void {
	output.u8(info.queryKind);
	if (info.queryKind === 0) return;
	output.string(info.initialUser);
	output.string(info.initialQueryId);
	output.string(info.initialAddress);
	output.u64(info.initialStart);
	output.u8(info.interface);
	const [major, minor, patch] = info.version;
	if (info.interface === 1) {
		output.string(info.osUser);
		output.string(info.hostName);
		output.string(info.clientName);
		output.varUInt(major);
		output.varUInt(minor);
		output.varUInt(info.revision);
	} else if (info.interface === 2) {
		output.u8(info.httpMethod);
		output.string(info.httpUserAgent);
		output.string(info.forwardedFor);
		output.string(info.httpReferer);
	}
	output.string(info.quotaKey);
	output.varUInt(info.distributedDepth);
	if (info.interface === 1) output.varUInt(patch);
	// No trace of OpenTelemetry, and nothing about replicas that work together.
	output.u8(0);
	output.varUInt(0);
	output.varUInt(0);
	output.varUInt(0);
}

export async function readClientInfo(input: ByteInput): Promise<WireClientInfo> {
	const info = emptyClientInfo();
	info.queryKind = (await input.u8()) as WireClientInfo["queryKind"];
	if (info.queryKind === 0) return info;
	info.initialUser = await input.string();
	info.initialQueryId = await input.string();
	info.initialAddress = await input.string();
	info.initialStart = await input.u64();
	info.interface = await input.u8();
	if (info.interface === 1) {
		info.osUser = await input.string();
		info.hostName = await input.string();
		info.clientName = await input.string();
		info.version[0] = await input.varUInt();
		info.version[1] = await input.varUInt();
		info.revision = await input.varUInt();
	} else if (info.interface === 2) {
		info.httpMethod = await input.u8();
		info.httpUserAgent = await input.string();
		info.forwardedFor = await input.string();
		info.httpReferer = await input.string();
	}
	info.quotaKey = await input.string();
	info.distributedDepth = await input.varUInt();
	if (info.interface === 1) info.version[2] = await input.varUInt();
	const hasTrace = (await input.u8()) !== 0;
	if (hasTrace) {
		await input.take(16 + 8);
		await input.string();
		await input.u8();
	}
	await input.varUInt();
	await input.varUInt();
	await input.varUInt();
	return info;
}
