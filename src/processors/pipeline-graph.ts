import type { Header } from "../common/block.ts";
import { encodeUtf8 } from "../common/bstr.ts";
import { describeColumn } from "../functions/core/structure.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { sameHeader } from "./explain.ts";
import { PipelineModel, type ProcessorModel } from "./pipeline-model.ts";
import type { PlanStep } from "./plan.ts";
import { JoinStep } from "./steps/join.ts";

interface Edge {
	readonly to: GraphNode;
	readonly header: Header;
}

interface GraphNode {
	readonly processor: ProcessorModel;
	/** Proton knows none for sources and joins. */
	readonly step: PlanStep | undefined;
	readonly edges: Edge[];
}

/** An output that nothing reads yet. */
interface OpenPort {
	readonly from: GraphNode;
	readonly header: Header;
	/** Number of the input of the step that it comes from. */
	readonly side: number;
}

/** The processors that Proton would have for a query, with the connections between them. */
export class PipelineGraph {
	readonly model: PipelineModel;
	readonly #nodes: GraphNode[] = [];
	#open: OpenPort[] = [];
	/** Outputs of the last processors, as long as more of the same name follow. */
	#fresh: OpenPort[] = [];

	/** Starts with one stream, or with the processors of a plan, which must be ready to run. */
	constructor(plan: PlanStep | undefined, context: QueryContext) {
		if (plan) this.model = this.#visit(plan, context);
		else (this.model = new PipelineModel([])).streams = 1;
		this.grow(plan);
	}

	#visit(step: PlanStep, context: QueryContext): PipelineModel {
		const open: OpenPort[] = [];
		const models = step.inputs.map((input, side) => {
			this.#open = [];
			const model = this.#visit(input, context);
			for (const processor of model.take()) this.#connect(processor, input);
			this.#endStage();
			for (const port of this.#open) open.push({ ...port, side });
			return model;
		});
		this.#open = open;
		const model = step.modelPipeline(models, context);
		models.forEach((other, side) => {
			if (other !== model) for (const processor of other.take()) this.#connect(processor, step.inputs[side], side);
			this.#endStage();
		});
		return model;
	}

	/** Adds the processors that {@link model} has got since the last call. */
	grow(step?: PlanStep): void {
		this.#endStage();
		for (const processor of this.model.take()) this.#connect(processor, step);
	}

	/** The next processors read what the last ones gave, and leave the rest, such as totals, for later. */
	#endStage(): void {
		this.#open = [...this.#fresh, ...this.#open].sort((a, b) => a.side - b.side);
		this.#fresh = [];
	}

	#take(name: string, side: number | undefined): OpenPort | undefined {
		if (!this.#open.some((port) => side === undefined || port.side === side)) this.#endStage();
		// What is thrown away are totals and extremes.
		if (name === "NullSink") return this.#open.pop();
		const at = side === undefined ? 0 : this.#open.findIndex((port) => port.side === side);
		return this.#open.splice(Math.max(at, 0), 1)[0];
	}

	#connect(processor: ProcessorModel, step: PlanStep | undefined, side?: number): void {
		const node: GraphNode = { processor, step: processor.inputs === 0 || step instanceof JoinStep ? undefined : step, edges: [] };
		if (this.#nodes.at(-1)?.processor.name !== processor.name) this.#endStage();
		const joins = processor.name === "JoiningTransform" && processor.inputs === 2;
		for (let i = 0; i < processor.inputs; i++) {
			const port = this.#take(processor.name, joins ? i : side);
			port?.from.edges.push({ to: node, header: port.header });
		}
		this.#nodes.push(node);
		for (const header of processor.outputs) this.#fresh.push({ from: node, header, side: side ?? 0 });
	}

	/** All processors one by one. */
	lines(): string[] {
		const ids = new Map(this.#nodes.map((node, i) => [node, i + 1]));
		return [
			...["digraph", "{", '  rankdir="LR";', "  { node [shape = rect]"],
			...this.#nodes.map((node) => {
				const { name, description } = node.processor;
				return `    n${ids.get(node)}[label="${name}${description ? `:${description}` : ""}"];`;
			}),
			"  }",
			...this.#nodes.flatMap((node) => node.edges.map(({ to }) => `  n${ids.get(node)} -> n${ids.get(to)};`)),
			"}",
		];
	}

	/** Processors of the same name and step are one box, connections between the same boxes one arrow. */
	compactLines(withHeader: boolean): string[] {
		const boxes: { id: number; name: string; step: PlanStep | undefined; nodes: GraphNode[] }[] = [];
		const boxOf = new Map<GraphNode, (typeof boxes)[number]>();
		for (const node of this.#nodes) {
			const { step, processor } = node;
			let box = boxes.find((other) => other.step === step && other.name === processor.name);
			if (!box) boxes.push((box = { id: boxes.length + 1, name: processor.name, step, nodes: [] }));
			box.nodes.push(node);
			boxOf.set(node, box);
		}
		const steps = [...new Set([undefined, ...boxes.map(({ step }) => step)])];
		const groups = steps.map((step) => boxes.filter((box) => box.step === step).sort((a, b) => (a.name < b.name ? -1 : 1)));

		const lines = ["digraph", "{", '  rankdir="LR";', "  { node [shape = rect]"];
		groups.forEach((group, i) => {
			const step = steps[i];
			if (step) {
				lines.push(`    subgraph cluster_${i - 1} {`, `      label ="${step.name}";`, "      style=filled;", "      color=lightgrey;");
				lines.push("      node [style=filled,color=white];", "      { rank = same;");
			}
			for (const { id, name, nodes } of group) {
				const { description } = nodes[0]!.processor;
				lines.push(
					`        n${id} [label="${name}${nodes.length > 1 ? ` ${times}${nodes.length}` : ""}${description ? ` ${description}` : ""}"];`,
				);
			}
			if (step) lines.push("      }", "    }");
		});
		lines.push("  }");
		for (const box of groups.flat()) {
			const arrows: { to: (typeof boxes)[number]; header: Header; count: number }[] = [];
			for (const edge of box.nodes.flatMap(({ edges }) => edges)) {
				const to = boxOf.get(edge.to)!;
				const known = arrows.find((arrow) => arrow.to === to && (!withHeader || sameHeader(arrow.header, edge.header)));
				if (known) known.count++;
				else arrows.push({ to, header: edge.header, count: 1 });
			}
			for (const { to, header, count } of arrows) {
				const columns = withHeader ? header.map((column) => `\n${describeColumn(column)}`) : [];
				lines.push(...`  n${box.id} -> n${to.id} [label="${count > 1 ? times + count : ""}${columns.join("")}"];`.split("\n"));
			}
		}
		lines.push("}");
		return lines;
	}
}

const times = encodeUtf8("× ");
