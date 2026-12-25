import { DbError, SystemError } from "../common/errors.ts";

/** Programs of the user, for the engines `Executable` and `ExecutablePool`. */

/** Where the rows of a query go. */
export interface ScriptInput {
	/** Is done when the program has taken the bytes, or can take more. */
	write(bytes: Uint8Array): Promise<void>;
	close(): void;
}

/** A program that runs. */
export interface ScriptProcess {
	/** The standard input, and the descriptors from 3 on. */
	readonly inputs: readonly ScriptInput[];
	/** The next bytes of the output; nothing at the end. */
	read(): Promise<Uint8Array | undefined>;
	/** Closes its input, and ends it if it is still there some seconds later. */
	stop(seconds: number): void;
}

export interface Scripts {
	/** Absolute path of the folder that the programs must be in. */
	readonly folder: string;
	/** `path` starts from the folder. */
	exists(path: string): boolean;
	start(path: string, args: readonly string[], inputs: number): ScriptProcess;
}

/** Waits for a pipe, but not for ever. */
export async function withinTime<Value>(run: Promise<Value>, milliseconds: number, action: "read" | "write"): Promise<Value> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		const expire = (): void => reject(new DbError("TIMEOUT_EXCEEDED", `Pipe ${action} timeout exceeded ${milliseconds} milliseconds`));
		timer = setTimeout(expire, milliseconds);
	});
	try {
		return await Promise.race([run, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

export function cannotStart(path: string, error: Error): DbError {
	return new SystemError(0, `Cannot start ${path}: ${error.message}`, { cause: error });
}

/** Lets a number of things be used again and again, and not more of them at a time. */
export class Pool<Item> {
	readonly #create: () => Item;
	readonly #size: number;
	readonly #idle: Item[] = [];
	readonly #waiting: (() => void)[] = [];
	#used = 0;

	/** `size` is 0 if there is no limit. */
	constructor(create: () => Item, size: number) {
		this.#create = create;
		this.#size = size || Number.POSITIVE_INFINITY;
	}

	/** Gives nothing if none was free in time. */
	async borrow(milliseconds: number): Promise<Item | undefined> {
		if (this.#used < this.#size) this.#used++;
		else {
			const isFree = await new Promise<boolean>((resolve) => {
				const go = (): void => {
					clearTimeout(timer);
					resolve(true);
				};
				const timer = setTimeout(() => {
					this.#waiting.splice(this.#waiting.indexOf(go), 1);
					resolve(false);
				}, milliseconds);
				this.#waiting.push(go);
			});
			if (!isFree) return undefined;
		}
		try {
			return this.#idle.pop() ?? this.#create();
		} catch (error) {
			this.#leave();
			throw error;
		}
	}

	/** Gives an item back; without one it is not to be used again. */
	giveBack(item?: Item): void {
		if (item !== undefined) this.#idle.push(item);
		this.#leave();
	}

	#leave(): void {
		const next = this.#waiting.shift();
		if (next) next();
		else this.#used--;
	}

	/** Takes out all that nobody uses. */
	clear(): Item[] {
		return this.#idle.splice(0);
	}
}
