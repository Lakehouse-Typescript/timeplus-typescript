import { DbError } from "./errors.ts";

interface Waiting {
	readonly writes: boolean;
	readonly go: () => void;
}

/** Lets either several readers or one writer work at the same time. Who waits longest comes first. */
export class ReadWriteLock {
	#readers = 0;
	#isWriting = false;
	readonly #queue: Waiting[] = [];

	/** Waits for a place, and gives the function that has to be called once in the end. */
	async acquire(kind: "read" | "write", milliseconds: number): Promise<() => void> {
		const writes = kind === "write";
		if (this.#queue.length > 0 || !this.#isFree(writes)) {
			await new Promise<void>((resolve, reject) => {
				const waiting: Waiting = {
					writes,
					go: () => {
						clearTimeout(timer);
						resolve();
					},
				};
				const timer = setTimeout(() => {
					this.#queue.splice(this.#queue.indexOf(waiting), 1);
					reject(new DbError("TIMEOUT_EXCEEDED", "Lock timeout exceeded"));
					this.#next();
				}, milliseconds);
				this.#queue.push(waiting);
			});
		} else this.#enter(writes);
		let isHeld = true;
		return () => {
			if (!isHeld) return;
			isHeld = false;
			if (writes) this.#isWriting = false;
			else this.#readers--;
			this.#next();
		};
	}

	#isFree(writes: boolean): boolean {
		return !this.#isWriting && !(writes && this.#readers > 0);
	}

	#enter(writes: boolean): void {
		if (writes) this.#isWriting = true;
		else this.#readers++;
	}

	#next(): void {
		for (let first = this.#queue[0]; first && this.#isFree(first.writes); first = this.#queue[0]) {
			this.#queue.shift();
			this.#enter(first.writes);
			first.go();
		}
	}
}
