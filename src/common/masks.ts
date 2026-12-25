/** Keeps what the configuration of a server calls secret out of logs and messages. All databases of a process have the same rules. */

type Mask = (text: string) => string;

let masks: readonly Mask[] = [];

/** Each mask gets what the one before it has left. A database without masks leaves those of others as they are. */
export function setMasks(own: readonly Mask[]): void {
	if (own.length > 0) masks = own;
}

export const maskText: Mask = (text) => masks.reduce((shown, mask) => mask(shown), text);
