import { DbError, toDbError } from "../../common/errors.ts";
import { backQuote } from "../../parser/index.ts";
import { type ConfigNode, newNode } from "../../server/config/node.ts";
import { parseYaml } from "../../server/config/yaml.ts";
import { PlaceConfig } from "./config.ts";
import type { Disk } from "./disk.ts";
import { type LoadBalancing, StoragePolicy, Volume, type VolumeOptions } from "./policy.ts";

const excessive = (message: string): DbError => new DbError("EXCESSIVE_ELEMENT_IN_CONFIG", message);
const missing = (message: string): DbError => new DbError("NO_ELEMENTS_IN_CONFIG", message);

const isWord = (name: string): boolean => /^\w*$/.test(name);

function readLoadBalancing(config: PlaceConfig): LoadBalancing {
	const text = config.string("load_balancing", "round_robin");
	if (text !== "round_robin" && text !== "least_used") throw excessive(`'${text}' is not valid load_balancing value`);
	return text;
}

/** Names of the disks of a volume. */
const diskNames = ({ sections }: PlaceConfig): string[] =>
	sections.filter(([name]) => name.startsWith("disk")).map(([, { node }]) => node.text.trim());

/** Everything about a volume but its disks. Each value is checked to be of the right type. */
function readVolume(config: PlaceConfig): Omit<VolumeOptions, "name" | "disks"> & { readonly partShare: number | undefined } {
	return {
		maxPartSize: config.size("max_data_part_size_bytes"),
		partShare: config.has("max_data_part_size_ratio") ? config.number("max_data_part_size_ratio") : undefined,
		movesOnInsert: config.bool("perform_ttl_move_on_insert", true),
		avoidsMerges: config.bool("prefer_not_to_merge"),
		priority: config.has("volume_priority") ? config.size("volume_priority") : undefined,
		leastUsedTtl: config.size("least_used_ttl_ms", 60_000),
		loadBalancing: readLoadBalancing(config),
	};
}

function makeVolume(name: string, config: PlaceConfig, allDisks: ReadonlyMap<string, Disk>): Volume {
	const { partShare, ...options } = readVolume(config);
	const disks = diskNames(config).map((diskName) => {
		const disk = allDisks.get(diskName);
		if (!disk) throw new DbError("UNKNOWN_DISK", `Unknown disk ${diskName}`);
		return disk;
	});
	if (disks.length === 0) throw missing("Volume must contain at least one disk");
	if (partShare === undefined) return new Volume({ name, disks, ...options });
	if (config.has("max_data_part_size_bytes")) {
		throw excessive("Only one of 'max_data_part_size_bytes' and 'max_data_part_size_ratio' should be specified.");
	}
	if (partShare < 0) throw excessive("'max_data_part_size_ratio' have to be not less then 0.");
	const bytes = disks.reduce((sum, { total }) => sum + total, 0);
	return new Volume({ name, disks, ...options, maxPartSize: Math.floor((bytes * partShare) / disks.length) });
}

/** Makes a policy as its configuration describes it. */
export function makePolicy(name: string, config: PlaceConfig, disks: ReadonlyMap<string, Disk>): StoragePolicy {
	const volumes = (config.section("volumes")?.sections ?? []).map(([volumeName, volume]) => {
		if (isWord(volumeName)) return makeVolume(volumeName, volume, disks);
		throw excessive(`Volume name can contain only alphanumeric and '_' in storage policy ${backQuote(name)} (${volumeName})`);
	});
	return new StoragePolicy(name, volumes, config.has("move_factor") ? config.number("move_factor") : undefined);
}

/** Reads the policy in a statement and checks what can be checked before anything is made of it. */
export function readPolicy(name: string, text: string, disks: ReadonlyMap<string, Disk>): PlaceConfig {
	let root: ConfigNode;
	try {
		root = parseYaml(text);
	} catch (error) {
		const { codeName, message } = toDbError(error);
		if (codeName !== "CANNOT_PARSE_YAML") throw error;
		throw new DbError(codeName, `Unable to parse YAML content: ${text}, ${message.slice(message.indexOf("yaml-cpp"))}`);
	}
	const config = new PlaceConfig(root);
	const volumes = config.section("volumes");
	if (!volumes) throw missing("Invalid storage policy yaml configuration, missing 'volumes' node");
	// Policies that were made with a statement always have this number.
	const moveFactor = config.number("move_factor", 0.1);
	for (const [volumeName, volume] of volumes.sections) {
		if (!isWord(volumeName)) {
			const policy = backQuote(name);
			throw excessive(`Volume name can contain only alphanumeric and '_' in storage policy ${policy} (${volumeName})`);
		}
		readVolume(volume);
		const names = diskNames(volume);
		const unknown = names.find((diskName) => !disks.has(diskName));
		if (unknown !== undefined) {
			throw new DbError("INVALID_CONFIG_PARAMETER", `Disk '${unknown}' in volume '${volumeName}' does not exists.`);
		}
		if (names.length === 0) throw missing(`Volume ${volumeName} must contain at least one disk.`);
	}
	return new PlaceConfig(newNode(name, [volumes.node, newNode("move_factor", [], String(moveFactor))]));
}
