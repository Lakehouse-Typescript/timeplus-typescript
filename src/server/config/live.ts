import { encodeUtf8, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { Regex } from "../../common/regex/index.ts";
import { settingInfo } from "../../common/settings.ts";
import { serverSettings } from "../../storage/system/lists.ts";
import { type Note, readMemoryLimits } from "./memory.ts";
import type { Configuration } from "./node.ts";

/** Settings of queries have no effect outside of a profile, so one that is there is a mistake. */
function checkNoQuerySettings(config: Configuration, path: string): void {
	if (config.bool("skip_check_for_incorrect_settings")) return;
	const name = config.keys("").find((key) => settingInfo(key));
	if (name === undefined) return;
	throw new DbError(
		"UNKNOWN_ELEMENT_IN_CONFIG",
		`A setting '${name}' appeared at top level in config ${path}. But it is user-level setting that should be located in users.xml inside <profiles> section for specific profile. You can add it to <profiles><default> if you want to change default value of this setting. You can also disable the check - specify <skip_check_for_incorrect_settings>1</skip_check_for_incorrect_settings> in the main configuration file.`,
	);
}

/** What the engine takes from the configuration and what can change while it runs. */
export class LiveConfig {
	readonly macros = new Map<string, string>();
	/** By the names in `system.server_settings`. */
	readonly serverSettings = new Map<string, string>();
	readonly memoryLimits = { total: 0, query: 0, merges: 0 };
	/** What the log is to tell of the last {@link read}. */
	notes: readonly Note[] = [];
	/** The hosts that queries may ask for data; all if it is left out. */
	#hosts: { names: ReadonlySet<string>; patterns: readonly Regex[] } | undefined;

	/** Takes the values of a configuration in place of the ones before. `path` is for messages. */
	read(config: Configuration, path: string): void {
		checkNoQuerySettings(config, path);
		this.macros.clear();
		for (const name of config.keys("macros")) this.macros.set(encodeUtf8(name), encodeUtf8(config.string(`macros.${name}`)));
		this.serverSettings.clear();
		for (const name of [...serverSettings.map(([name]) => name), "max_stream_size_to_drop"]) {
			if (config.has(name)) this.serverSettings.set(name, encodeUtf8(config.string(name)));
		}
		const { limits, notes } = readMemoryLimits(config);
		Object.assign(this.memoryLimits, limits);
		this.notes = notes;
		const hosts = (name: string): string[] => config.list("remote_url_allow_hosts", name);
		const patterns = hosts("host_regexp").map((pattern) => new Regex(`^(?:${encodeUtf8(pattern)})$`));
		this.#hosts = config.has("remote_url_allow_hosts") ? { names: new Set(hosts("host")), patterns } : undefined;
	}

	/** Whether queries may use an address. */
	allows(address: string): boolean {
		if (!this.#hosts) return true;
		const url = URL.parse(address);
		if (!url) return false;
		const port = url.port || { "http:": "80", "https:": "443" }[url.protocol] || "0";
		const { names, patterns } = this.#hosts;
		return [url.hostname, `${url.hostname}:${port}`].some((place) => {
			const bytes = stringToBytes(place);
			return names.has(place) || patterns.some((pattern) => pattern.test(bytes, 0, bytes.length));
		});
	}
}
