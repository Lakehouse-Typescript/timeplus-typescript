/** What the compressor and the decompressor of LZMA have in common: the probabilities and the states. */

export const STATES = 12;
export const POSITION_STATES = 16;
/** From this state on the last thing was a match. */
export const AFTER_MATCH = 7;

/** The parts of the table with the probabilities. Each number is where a part begins. */
const LENGTH_SIZE = 2 + 2 * (POSITION_STATES << 3) + 256;
export const IS_MATCH = 0;
export const IS_REPEAT = IS_MATCH + STATES * POSITION_STATES;
export const IS_REPEAT_0 = IS_REPEAT + STATES;
export const IS_REPEAT_1 = IS_REPEAT_0 + STATES;
export const IS_REPEAT_2 = IS_REPEAT_1 + STATES;
export const IS_LONG_REPEAT = IS_REPEAT_2 + STATES;
export const DISTANCE_SLOT = IS_LONG_REPEAT + STATES * POSITION_STATES;
export const DISTANCE_SPECIAL = DISTANCE_SLOT + (4 << 6);
export const DISTANCE_ALIGN = DISTANCE_SPECIAL + 128;
export const MATCH_LENGTH = DISTANCE_ALIGN + 16;
export const REPEAT_LENGTH = MATCH_LENGTH + LENGTH_SIZE;
export const LITERAL = REPEAT_LENGTH + LENGTH_SIZE;
export const LITERAL_SIZE = 0x300;

/** The parts of the table of lengths. */
export const LENGTH_LOW = 2;
export const LENGTH_MIDDLE = LENGTH_LOW + (POSITION_STATES << 3);
export const LENGTH_HIGH = LENGTH_MIDDLE + (POSITION_STATES << 3);

/** Probabilities are numbers of 11 bits, and move by 1/32 towards what came. */
export const PROBABILITY_BITS = 11;
export const PROBABILITY_ONE = 1 << PROBABILITY_BITS;
export const PROBABILITY_SHIFT = 5;

export const afterLiteral = (state: number): number => (state < 4 ? 0 : state < 10 ? state - 3 : state - 6);
export const afterMatch = (state: number): number => (state < AFTER_MATCH ? 7 : 10);
export const afterRepeat = (state: number): number => (state < AFTER_MATCH ? 8 : 11);
export const afterShortRepeat = (state: number): number => (state < AFTER_MATCH ? 9 : 11);

/** How literals and positions are used: `lc`, `lp` and `pb` in one byte. */
export interface LzmaProperties {
	/** Bits of the last byte that choose the probabilities of a literal. */
	readonly literalBits: number;
	/** Bits of the position that do. */
	readonly literalPositionBits: number;
	readonly positionBits: number;
}

export const newProbabilities = ({ literalBits, literalPositionBits }: LzmaProperties): Uint16Array =>
	new Uint16Array(LITERAL + (LITERAL_SIZE << (literalBits + literalPositionBits))).fill(PROBABILITY_ONE >> 1);
