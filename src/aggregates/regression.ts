/** `stochastic_linear_regression` and `stochastic_logistic_regression`: models that learn from rows in small batches. */
import type { ArrayBuilder, Column, ColumnBuilder } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { exp } from "../common/exp.ts";
import { ArrayType, types } from "../types/index.ts";
import { floatReader, numericWidth } from "./numbers.ts";
import {
	BoundAggregate,
	type Call,
	defineAggregate,
	getString,
	illegalType,
	numberParameter,
	type RowStep,
	unsignedParameter,
	wrongCount,
} from "./support.ts";

/** Weights have one place for each argument after the first, and in most of the arrays one more for the bias. */
interface Model {
	weights: Float64Array;
	bias: number;
	/** How often the weights have changed. */
	steps: number;
	/** Sums over the rows of the current batch. */
	gradient: Float64Array;
	rows: number;
	/** What methods keep from step to step. They are empty at first. */
	momentum: Float64Array;
	/** Only for `Adam`, as is all that follows. */
	squares: Float64Array;
	power1: number;
	power2: number;
}

interface Method {
	/** How many arrays of the method states have. */
	readonly arrays: 0 | 1 | 2;
	/** Whether the arrays get their size with the first row and not with the first step. */
	readonly startsEarly: boolean;
	/** Whether gradients are taken where the momentum would lead to. */
	readonly looksAhead: boolean;
	update(model: Model, rate: number): void;
}

const BETA1 = 0.9;
const BETA2 = 0.999;
const EPSILON = 0.000001;
const NESTEROV_ALPHA = 0.9;
const MOMENTUM_ALPHA = 0.1;

const zeros = (list: Float64Array, length: number): Float64Array => (list.length === 0 ? new Float64Array(length) : list);

function updateByMomentum(alpha: number): Method["update"] {
	return (model, rate) => {
		const { weights, gradient, rows } = model;
		model.momentum = zeros(model.momentum, gradient.length);
		const { momentum } = model;
		for (let i = 0; i < gradient.length; i++) momentum[i] = momentum[i]! * alpha + (rate * gradient[i]!) / rows;
		for (let i = 0; i < weights.length; i++) weights[i]! += momentum[i]!;
		model.bias += momentum[weights.length]!;
	};
}

const methods: Readonly<Record<string, Method>> = {
	SGD: {
		arrays: 0,
		startsEarly: false,
		looksAhead: false,
		update(model, rate) {
			const { weights, gradient, rows } = model;
			for (let i = 0; i < weights.length; i++) weights[i]! += (rate * gradient[i]!) / rows;
			model.bias += (rate * gradient[weights.length]!) / rows;
		},
	},
	Momentum: { arrays: 1, startsEarly: false, looksAhead: false, update: updateByMomentum(MOMENTUM_ALPHA) },
	Nesterov: { arrays: 1, startsEarly: true, looksAhead: true, update: updateByMomentum(NESTEROV_ALPHA) },
	Adam: {
		arrays: 2,
		startsEarly: true,
		looksAhead: false,
		update(model, rate) {
			const { weights, gradient, rows, power1, power2 } = model;
			model.momentum = zeros(model.momentum, gradient.length);
			model.squares = zeros(model.squares, gradient.length);
			const { momentum, squares } = model;
			for (let i = 0; i < gradient.length; i++) {
				const value = gradient[i]! / rows;
				momentum[i] = BETA1 * momentum[i]! + (1 - BETA1) * value;
				squares[i] = BETA2 * squares[i]! + (1 - BETA2) * value * value;
			}
			const step = (i: number) => (rate * momentum[i]!) / ((1 - power1) * (Math.sqrt(squares[i]! / (1 - power2)) + EPSILON));
			for (let i = 0; i < weights.length; i++) weights[i]! += step(i);
			model.bias += step(weights.length);
			model.power1 *= BETA1;
			model.power2 *= BETA2;
		},
	},
};

interface Kind {
	/** Adds the gradient of a row for some weights to the sums of a model. */
	learn(gradient: Float64Array, weights: Float64Array, bias: number, regularization: number, target: number, row: Float64Array): void;
	/** The answer for a row whose weighted sum is known. */
	answer(sum: number): number;
}

const learnLinear: Kind["learn"] = (gradient, weights, bias, regularization, target, row) => {
	let error = target - bias;
	for (let i = 0; i < weights.length; i++) error -= weights[i]! * row[i]!;
	error *= 2;
	gradient[weights.length]! += error;
	for (let i = 0; i < weights.length; i++) gradient[i]! += error * row[i]! - 2 * regularization * weights[i]!;
};

const learnLogistic: Kind["learn"] = (gradient, weights, bias, regularization, target, row) => {
	let sum = bias;
	for (let i = 0; i < weights.length; i++) sum += weights[i]! * row[i]!;
	const divisor = exp(sum * target) + 1;
	gradient[weights.length]! += target / divisor;
	for (let i = 0; i < weights.length; i++) gradient[i]! += (target * row[i]!) / divisor - 2 * regularization * weights[i]!;
};

function mix(own: Float64Array, share: number, other: Float64Array): void {
	for (let i = 0; i < own.length; i++) own[i] = own[i]! * share + (other[i] ?? 0) * (1 - share);
}

const linear: Kind = { learn: learnLinear, answer: (sum) => sum };
const logistic: Kind = { learn: learnLogistic, answer: (sum) => 1 / (1 + exp(-sum)) };

export class RegressionFunction extends BoundAggregate<Model> {
	readonly resultType = new ArrayType(types.float64);
	readonly #kind: Kind;
	readonly #rate: number;
	readonly #regularization: number;
	readonly #batch: number;
	readonly #method: Method;
	readonly #width: number;
	readonly #row: Float64Array;
	readonly #ahead: Float64Array;

	constructor({ name, types: argumentTypes, parameters }: Call, kind: Kind) {
		super(name, argumentTypes, parameters);
		if (parameters.length > 4) {
			wrongCount(
				`Aggregate function ${name} requires at most four parameters: learning_rate, l2_regularization_coef, mini-batch size and weights_updater method`,
			);
		}
		if (argumentTypes.length < 2) wrongCount(`Aggregate function ${name} requires at least two arguments: target and model's parameters`);
		argumentTypes.forEach((type, i) => {
			const width = numericWidth(type);
			if (width > 0 && width <= 8 && !type.id.startsWith("enum")) return;
			illegalType(`Argument ${i} of type ${type.name} must be numeric for aggregate function ${name}`);
		});
		const [rate, regularization, batch, method] = parameters;
		this.#rate = rate === undefined ? 1 : numberParameter(rate);
		this.#regularization = regularization === undefined ? 0.5 : numberParameter(regularization);
		this.#batch = batch === undefined ? 15 : unsignedParameter(batch);
		const methodName = method === undefined ? "Adam" : getString(method);
		if (!Object.hasOwn(methods, methodName)) {
			illegalType("Invalid parameter for weights updater. The only supported are 'SGD', 'Momentum' and 'Nesterov'");
		}
		this.#method = methods[methodName]!;
		this.#kind = kind;
		this.#width = argumentTypes.length - 1;
		this.#row = new Float64Array(this.#width);
		this.#ahead = new Float64Array(this.#width);
	}

	create(): Model {
		return {
			weights: new Float64Array(this.#width),
			bias: 0,
			steps: 0,
			gradient: new Float64Array(this.#width + 1),
			rows: 0,
			momentum: new Float64Array(0),
			squares: new Float64Array(0),
			power1: BETA1,
			power2: BETA2,
		};
	}

	bind(args: readonly Column[]): RowStep<Model> {
		const [target, ...rest] = args.map((column, i) => floatReader(this.argumentTypes[i]!, column)) as [
			(row: number) => number,
			...((row: number) => number)[],
		];
		const values = this.#row;
		const { startsEarly, looksAhead, arrays } = this.#method;
		return (model, row) => {
			for (let i = 0; i < rest.length; i++) values[i] = rest[i]!(row);
			const { gradient } = model;
			if (startsEarly && model.momentum.length === 0) {
				model.momentum = new Float64Array(gradient.length);
				if (arrays === 2) model.squares = new Float64Array(gradient.length);
			}
			let { weights, bias } = model;
			if (looksAhead) {
				const ahead = this.#ahead;
				for (let i = 0; i < ahead.length; i++) ahead[i] = weights[i]! + model.momentum[i]! * NESTEROV_ALPHA;
				bias += model.momentum[weights.length]! * NESTEROV_ALPHA;
				weights = ahead;
			}
			this.#kind.learn(gradient, weights, bias, this.#regularization, target(row), values);
			if (++model.rows === this.#batch) this.#step(model);
		};
	}

	/** Changes the weights by what the rows of the batch say, and starts a new batch. */
	#step(model: Model): void {
		if (model.rows === 0) return;
		this.#method.update(model, this.#rate);
		model.rows = 0;
		model.steps++;
		model.gradient.fill(0);
	}

	/** What a model says about a row. */
	predict({ weights, bias }: Model, features: readonly ((row: number) => number)[], row: number): number {
		let sum = bias;
		for (let i = 0; i < features.length; i++) sum += weights[i]! * features[i]!(row);
		return this.#kind.answer(sum);
	}

	merge(model: Model, other: Model): void {
		if (model.steps === 0 && other.steps === 0) return;
		this.#step(model);
		// the model that has learned more counts for more
		const share = (model.steps * model.steps) / (model.steps * model.steps + other.steps * other.steps);
		mix(model.weights, share, other.weights);
		model.bias = model.bias * share + other.bias * (1 - share);
		model.steps += other.steps;
		if (this.#method.startsEarly) {
			model.momentum = zeros(model.momentum, other.momentum.length);
			model.squares = zeros(model.squares, other.squares.length);
		}
		if (this.#method.arrays === 2 && other.momentum.length === 0) return;
		mix(model.momentum, share, other.momentum);
		mix(model.squares, share, other.squares);
		model.power1 *= other.power1;
		model.power2 *= other.power2;
	}

	result({ weights, bias }: Model, output: ColumnBuilder): void {
		const array = output as ArrayBuilder;
		for (const weight of weights) array.data.append(weight);
		array.data.append(bias);
		array.commit();
	}

	serialize({ weights, bias, steps, gradient, rows, momentum, squares }: Model, output: ByteWriter): void {
		output.f64(bias);
		writeFloats(weights, output);
		output.u64(BigInt(steps));
		writeFloats(gradient, output);
		output.u64(BigInt(rows));
		if (this.#method.arrays >= 1) writeFloats(momentum, output);
		if (this.#method.arrays >= 2) writeFloats(squares, output);
	}

	deserialize(input: ByteReader): Model {
		const model = this.create();
		model.bias = input.f64();
		model.weights = readFloats(input, this.#width);
		model.steps = Number(input.u64());
		model.gradient = readFloats(input, this.#width + 1);
		model.rows = Number(input.u64());
		if (this.#method.arrays >= 1) model.momentum = readFloats(input);
		if (this.#method.arrays >= 2) model.squares = readFloats(input);
		return model;
	}

	override clone(model: Model): Model {
		const { weights, gradient, momentum, squares } = model;
		return { ...model, weights: weights.slice(), gradient: gradient.slice(), momentum: momentum.slice(), squares: squares.slice() };
	}
}

function writeFloats(list: Float64Array, output: ByteWriter): void {
	output.varUInt(list.length);
	for (const value of list) output.f64(value);
}

/** Reads a list, which gets at least `length` places. */
function readFloats(input: ByteReader, length = 0): Float64Array {
	const size = input.varUInt();
	input.need(8 * size);
	const list = new Float64Array(Math.max(size, length));
	for (let i = 0; i < size; i++) list[i] = input.f64();
	return list;
}

export function registerRegression(): void {
	defineAggregate("stochastic_linear_regression", (call) => new RegressionFunction(call, linear));
	defineAggregate("stochastic_logistic_regression", (call) => new RegressionFunction(call, logistic));
}
