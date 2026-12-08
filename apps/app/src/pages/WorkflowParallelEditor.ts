import { AutomationNodeId, MAX_AUTOMATION_PARALLEL_BRANCHES } from "@checkfu/sdk/Schemas"
import type { AutomationParallelNode } from "@checkfu/sdk/Schemas"
import { Button, Field, Input } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"
import { Schema } from "effect"
import {
	ChildDraft,
	childDraftOf,
	childNodeOf,
	emptyChildDraft,
	workflowChildFields,
} from "./WorkflowChildEditor.ts"

const BranchDraft = Schema.Struct({ name: Schema.String, child: ChildDraft })
export const ParallelDraft = Schema.Array(BranchDraft)
type ParallelDraft = typeof ParallelDraft.Type
type ParallelNode = typeof AutomationParallelNode.Encoded

export const emptyParallelDraft: ParallelDraft = [
	{ name: "branch_1", child: emptyChildDraft },
	{ name: "branch_2", child: emptyChildDraft },
]
const validName = Schema.is(AutomationNodeId)

export const parallelDraftOf = (node: ParallelNode): ParallelDraft =>
	Object.entries(node.branches).map(([name, child]) => ({ name, child: childDraftOf(child) }))

const branchProblem = (draft: ParallelDraft, name: string) =>
	!validName(name)
		? "Start with a lowercase letter. Use lowercase letters, numbers or underscores."
		: draft.filter((branch) => branch.name === name).length > 1
			? "Use a different name for each branch."
			: undefined

export function parallelNodeOf(draft: ParallelDraft, parent: string): ParallelNode | undefined {
	if (draft.length < 2 || draft.length > MAX_AUTOMATION_PARALLEL_BRANCHES) {
		return undefined
	}
	const branches: Array<readonly [string, ParallelNode["branches"][string]]> = []
	for (const { name, child } of draft) {
		const node = childNodeOf(child, parent)
		if (node === undefined || branchProblem(draft, name) !== undefined) {
			return undefined
		}
		const { type: _type, then: _then, ...branch } = node
		branches.push([name, branch])
	}
	return {
		type: "parallel",
		branches: Object.fromEntries(branches),
		then: { out: null, error: null },
	}
}

export function workflowParallelFields<M>(
	h: Html.H<M>,
	field: string,
	parent: string,
	draft: ParallelDraft,
	busy: boolean,
	edit: (next: ParallelDraft) => M,
) {
	const change = (index: number, branch: typeof BranchDraft.Type) =>
		edit(draft.map((original, position) => (position === index ? branch : original)))
	const add = () => {
		let number = 1
		while (draft.some(({ name }) => name === `branch_${number}`)) {
			number += 1
		}
		return edit([...draft, { name: `branch_${number}`, child: emptyChildDraft }])
	}
	return [
		...draft.map((branch, index) => {
			const id = `${field}-branch-${index}`
			const error = branchProblem(draft, branch.name)
			return h.fieldset.children(
				h.legend.children(`Branch ${index + 1}`),
				Field(
					h,
					{ id, label: "Branch name", ...(error === undefined ? {} : { error }) },
					(attrs) => [
						Input(h)
							.attrs(attrs)
							.value(branch.name)
							.disabled(busy)
							.on("input", ({ value }) => change(index, { ...branch, name: value })),
					],
				),
				...workflowChildFields(h, id, parent, branch.child, busy, (child) =>
					change(index, { ...branch, child }),
				),
				draft.length <= 2
					? null
					: Button(h, { variant: "outline", size: "sm" })
							.disabled(busy)
							.on("click", edit(draft.filter((_, position) => position !== index)))
							.children("Remove branch"),
			)
		}),
		Button(h, { variant: "outline", size: "sm" })
			.disabled(busy || draft.length >= MAX_AUTOMATION_PARALLEL_BRANCHES)
			.on("click", add())
			.children("Add branch"),
	]
}
