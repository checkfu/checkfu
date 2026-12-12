import type { AutomationNode } from "@checkfu/sdk/Schemas"

export type BranchNode = Extract<typeof AutomationNode.Encoded, { readonly type: "if" | "decide" }>

interface LoopOptions {
	readonly exit: string
	readonly max_attempts: number
	readonly exhausted: string | null
}

export interface BranchExit {
	readonly name: string
	readonly target: string | null
}

export const nodeVisitKey = (node: string, visit: number) =>
	visit === 1 ? node : `${node}/${visit}`

export function branchExits(node: BranchNode): ReadonlyArray<BranchExit> {
	return node.type === "if"
		? [
				...node.cases.map(({ then }, index) => ({ name: `case_${index + 1}`, target: then })),
				{ name: "else", target: node.else },
			]
		: Object.entries(node.then).map(([name, target]) => ({ name, target }))
}

export const repeatExits = (
	node: BranchNode,
	repeat: LoopOptions,
	includeRepeat: boolean,
): ReadonlyArray<BranchExit> => [
	...branchExits(node).filter(({ name }) => includeRepeat || name !== repeat.exit),
	{ name: "repeat_exhausted", target: repeat.exhausted },
]

export function followRepeat(
	attempts: Map<string, number>,
	id: string,
	exit: string,
	target: string | null,
	repeat: LoopOptions | undefined,
) {
	if (repeat === undefined || exit !== repeat.exit) {
		return { target }
	}
	const attempt = (attempts.get(id) ?? 0) + 1
	attempts.set(id, attempt)
	const exhausted = attempt >= repeat.max_attempts
	return { target: exhausted ? repeat.exhausted : target, repeat: { attempt, exhausted } }
}
