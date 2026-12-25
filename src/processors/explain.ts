import { ColumnConst } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import { encodeUtf8 } from "../common/bstr.ts";
import { dumpStructure } from "../functions/core/structure.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { ARROW, JsonMap, jsonText } from "./json-text.ts";
import type { PipelineModel, ProcessorModel } from "./pipeline-model.ts";
import type { PlanStep } from "./plan.ts";
import { sortDescriptionText } from "./sort-description.ts";

/** What `EXPLAIN PLAN` shows about each step. */
export interface ExplainPlanOptions {
	readonly header?: boolean;
	/** On unless switched off. */
	readonly description?: boolean;
	readonly actions?: boolean;
	readonly indexes?: boolean;
	readonly sorting?: boolean;
}

const scopeNames = { chunk: "Chunk", stream: "Stream", global: "Global" } as const;

function stepLines(step: PlanStep, options: ExplainPlanOptions): string[] {
	const { name, description } = step;
	const lines = [options.description !== false && description !== "" ? `${name} (${description})` : name];
	const { header, sorted } = step.output;
	if (options.header) {
		if (header.length === 0) lines.push("Empty header");
		header.forEach((column, i) => {
			lines.push(`${i === 0 ? "Header: " : "        "}${column.name} ${column.type.name}`);
		});
	}
	if (options.sorting) {
		lines.push(sorted ? `Sorting (${scopeNames[sorted.scope]}): ${sortDescriptionText(sorted.columns)}` : "Sorting (None)");
	}
	if (options.actions) lines.push(...step.describeActions());
	if (options.indexes) lines.push(...step.describeIndexes());
	return lines;
}

/** Lines of `EXPLAIN PLAN`: each step, and indented below it those that it gets its rows from. */
export function explainPlan(plan: PlanStep, options: ExplainPlanOptions = {}): string[] {
	const lines: string[] = [];
	const visit = (step: PlanStep, prefix: string): void => {
		for (const line of stepLines(step, options)) lines.push(prefix + line);
		for (const input of step.inputs) visit(input, `${prefix}  `);
	};
	visit(plan, "");
	return lines;
}

function stepJson(step: PlanStep, options: ExplainPlanOptions): JsonMap {
	const map = new JsonMap().add("Node Type", step.name);
	if (options.description !== false && step.description !== "") map.add("Description", step.description);
	if (options.header) {
		map.add(
			"Header",
			step.header.map(({ name, type }) => new JsonMap().add("Name", name).add("Type", type.name)),
		);
	}
	if (options.actions) step.describeActionsJson(map);
	if (options.indexes) step.describeIndexesJson(map);
	if (step.inputs.length > 0) {
		map.add(
			"Plans",
			step.inputs.map((input) => stepJson(input, options)),
		);
	}
	return map;
}

/** The text of `EXPLAIN PLAN json = 1`, all of which is one row. */
export function explainPlanJson(plan: PlanStep, options: ExplainPlanOptions = {}): string {
	return jsonText([new JsonMap().add("Plan", stepJson(plan, options))]);
}

/** A step with the processors that Proton has for it. */
interface ModeledStep {
	readonly step: PlanStep;
	readonly inputs: readonly ModeledStep[];
	readonly model: PipelineModel;
	readonly processors: ProcessorModel[];
}

function modelStep(step: PlanStep, context: QueryContext): ModeledStep {
	const inputs = step.inputs.map((input) => modelStep(input, context));
	const model = step.modelPipeline(
		inputs.map((input) => input.model),
		context,
	);
	model.streaming = step.streaming;
	// What a join adds to its right side is shown there.
	for (const input of inputs) if (input.model !== model) input.processors.push(...input.model.take());
	return { step, inputs, model, processors: model.take() };
}

const times = encodeUtf8(" × ");

export const sameHeader = (a: Header, b: Header): boolean =>
	a.length === b.length && a.every(({ name, type }, i) => name === b[i]!.name && type.equals(b[i]!.type));

/** Name, type and kind of a column. */
export function columnText({ name, type, constant }: Header[number]): string {
	return `${name} ${type.name} ${dumpStructure(constant ? new ColumnConst(constant, 0) : type.createColumn(), type)}`;
}

function headerLines(header: Header, count: number): string[] {
	const label = `Header${count > 1 ? `${times}${count} ` : ""}: `;
	if (header.length === 0) return [`${label} empty`];
	return header.map((column, i) => {
		return `${i === 0 ? label : " ".repeat(label.length)}${column.name} ${column.type.name}: ${columnText(column)}`;
	});
}

function processorLines({ name, inputs, outputs, description }: ProcessorModel, count: number, withHeader: boolean): string[] {
	const ports = inputs !== 1 || outputs.length !== 1 ? ` ${inputs}${ARROW}${outputs.length}` : "";
	const lines = [`${name}${count > 1 ? times + count : ""}${ports}`];
	for (let start = 0, i = 0; withHeader && i < outputs.length; i++) {
		if (i + 1 < outputs.length && sameHeader(outputs[i]!, outputs[i + 1]!)) continue;
		lines.push(...headerLines(outputs[i]!, i + 1 - start));
		start = i + 1;
	}
	if (description) lines.push(`Description: ${description}`);
	return lines;
}

/** Lines of `EXPLAIN PIPELINE`: the processors of each step, the last one first. The plan must be ready to run. */
export function explainPipeline(plan: PlanStep, context: QueryContext, options: { readonly header?: boolean } = {}): string[] {
	const lines: string[] = [];
	const visit = ({ step, inputs, processors }: ModeledStep, offset: number): void => {
		lines.push(`${" ".repeat(offset)}(${step.name})`);
		let inner = offset;
		for (let last = processors.length - 1; last >= 0; ) {
			let first = last;
			while (first > 0 && processors[first - 1]!.name === processors[last]!.name) first--;
			const prefix = " ".repeat(inner);
			for (const line of processorLines(processors[first]!, last - first + 1, options.header ?? false)) lines.push(prefix + line);
			inner += 2;
			last = first - 1;
		}
		if (processors.length === 0) inner += 2;
		for (const input of inputs) visit(input, inner);
	};
	visit(modelStep(plan, context), 0);
	return lines;
}
