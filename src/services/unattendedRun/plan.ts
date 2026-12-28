import { logForDebugging } from "src/utils/debug.js";

// CODE-01 requirement 1: deterministic plan gate. A plan is a flat DAG of
// nodes; each node carries scope globs, dependencies and independent
// acceptance commands. Validation is pure and total: same plan in, same
// verdict out, no model judgment involved.

export type PlanNode = {
	id: string;
	title: string;
	scopeGlobs: string[];
	dependsOn: string[];
	acceptanceCommands: string[];
};

export type RunPlan = {
	nodes: PlanNode[];
};

export type PlanValidationResult =
	| { ok: true }
	| { ok: false; errors: string[] };

const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function validatePlan(plan: RunPlan): PlanValidationResult {
	const errors: string[] = [];
	const nodes = plan?.nodes;
	if (!Array.isArray(nodes) || nodes.length === 0) {
		return { ok: false, errors: ["plan must contain at least one node"] };
	}
	const seen = new Set<string>();
	for (const node of nodes) {
		if (
			!node ||
			typeof node.id !== "string" ||
			!NODE_ID_PATTERN.test(node.id)
		) {
			errors.push(`invalid node id: ${JSON.stringify((node as PlanNode)?.id)}`);
			continue;
		}
		if (seen.has(node.id)) {
			errors.push(`duplicate node id: ${node.id}`);
		}
		seen.add(node.id);
	}
	if (errors.length > 0) {
		logForDebugging(`unattendedRun plan rejected: ${errors.length} id errors`);
		return { ok: false, errors };
	}
	for (const node of nodes) {
		if (!Array.isArray(node.dependsOn)) {
			errors.push(`node ${node.id}: dependsOn must be an array`);
			continue;
		}
		for (const dep of node.dependsOn) {
			if (!seen.has(dep)) {
				errors.push(`node ${node.id}: unknown dependency ${dep}`);
			}
		}
		if (node.dependsOn.includes(node.id)) {
			errors.push(`node ${node.id}: depends on itself`);
		}
		if (!Array.isArray(node.scopeGlobs) || node.scopeGlobs.length === 0) {
			errors.push(`node ${node.id}: at least one scope glob is required`);
		} else {
			for (const glob of node.scopeGlobs) {
				if (typeof glob !== "string" || glob.trim().length === 0) {
					errors.push(`node ${node.id}: empty scope glob`);
				}
			}
		}
		if (
			!Array.isArray(node.acceptanceCommands) ||
			node.acceptanceCommands.length === 0
		) {
			errors.push(
				`node ${node.id}: at least one acceptance command is required`,
			);
		} else {
			for (const command of node.acceptanceCommands) {
				if (typeof command !== "string" || command.trim().length === 0) {
					errors.push(`node ${node.id}: empty acceptance command`);
				}
			}
		}
		if (typeof node.title !== "string" || node.title.trim().length === 0) {
			errors.push(`node ${node.id}: title is required`);
		}
	}
	if (errors.length > 0) {
		logForDebugging(
			`unattendedRun plan rejected: ${errors.length} field errors`,
		);
		return { ok: false, errors };
	}
	const cycle = findCycle(nodes);
	if (cycle) {
		logForDebugging(`unattendedRun plan rejected: cycle ${cycle.join("->")}`);
		return { ok: false, errors: [`dependency cycle: ${cycle.join(" -> ")}`] };
	}
	return { ok: true };
}

// Kahn topological sort; returns the cycle members when a cycle exists.
function findCycle(nodes: PlanNode[]): string[] | null {
	const indegree = new Map<string, number>();
	const dependents = new Map<string, string[]>();
	for (const node of nodes) {
		indegree.set(node.id, node.dependsOn.length);
		for (const dep of node.dependsOn) {
			const list = dependents.get(dep) ?? [];
			list.push(node.id);
			dependents.set(dep, list);
		}
	}
	const queue: string[] = [];
	for (const [id, degree] of indegree) {
		if (degree === 0) queue.push(id);
	}
	const sorted: string[] = [];
	while (queue.length > 0) {
		const id = queue.shift() as string;
		sorted.push(id);
		for (const next of dependents.get(id) ?? []) {
			const degree = (indegree.get(next) ?? 0) - 1;
			indegree.set(next, degree);
			if (degree === 0) queue.push(next);
		}
	}
	if (sorted.length === nodes.length) return null;
	const cycleNodes = nodes
		.map((n) => n.id)
		.filter((id) => !sorted.includes(id));
	return cycleNodes;
}

// Deterministic execution order for a valid plan (Kahn, stable by input order).
export function planExecutionOrder(plan: RunPlan): string[] {
	const indegree = new Map<string, number>();
	const dependents = new Map<string, string[]>();
	for (const node of plan.nodes) {
		indegree.set(node.id, node.dependsOn.length);
		for (const dep of node.dependsOn) {
			const list = dependents.get(dep) ?? [];
			list.push(node.id);
			dependents.set(dep, list);
		}
	}
	const order: string[] = [];
	const ready = plan.nodes
		.filter((n) => (indegree.get(n.id) ?? 0) === 0)
		.map((n) => n.id);
	while (ready.length > 0) {
		const id = ready.shift() as string;
		order.push(id);
		for (const next of dependents.get(id) ?? []) {
			const degree = (indegree.get(next) ?? 0) - 1;
			indegree.set(next, degree);
			if (degree === 0) ready.push(next);
		}
	}
	return order;
}
