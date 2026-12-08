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

const BranchDraft = Schema.Union([
	Schema.Struct({ name: Schema.String, start: Schema.String }),
	Schema.Struct({ name: Schema.String, child: ChildDraft }),
])
export const ParallelDraft = Schema.Array(BranchDraft)
type ParallelDraft = typeof ParallelDraft.Type
type ParallelNode = typeof AutomationParallelNode.Encoded

export const emptyParallelDraft: ParallelDraft = [
	{ name: "branch_1", child: emptyChildDraft },
	{ name: "branch_2", child: emptyChildDraft },
]
const validName = Schema.is(AutomationNodeId)

export const parallelDraftOf = (node: ParallelNode): ParallelDraft =>
	Object.entries(node.branches).map(([name, branch]) =>
		"start" in branch ? { name, start: branch.start } : { name, child: childDraftOf(branch) },
	)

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
	for (const entry of draft) {
		const { name } = entry
		if (branchProblem(draft, name) !== undefined) {
			return undefined
		}
		if ("start" in entry) {
			if (!validName(entry.start)) {
				return undefined
			}
			branches.push([name, { type: "inline", start: entry.start }])
			continue
		}
		const node = childNodeOf(entry.child, parent)
		if (node === undefined) {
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
	paths?: {
		readonly open: (start: string) => M
		readonly add?: M
		readonly remove: (name: string) => M | undefined
	},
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
			const removePath = "start" in branch ? paths?.remove(branch.name) : undefined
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
				...("start" in branch
					? [
							paths === undefined
								? null
								: Button(h, { variant: "outline", size: "sm" })
										.disabled(busy)
										.on("click", paths.open(branch.start))
										.children(`Open first step (${branch.start})`),
						]
					: workflowChildFields(h, id, parent, branch.child, busy, (child) =>
							change(index, { ...branch, child }),
						)),
				draft.length <= 2 || ("start" in branch && removePath === undefined)
					? null
					: Button(h, { variant: "outline", size: "sm" })
							.disabled(busy)
							.on("click", removePath ?? edit(draft.filter((_, position) => position !== index)))
							.children("Remove branch"),
			)
		}),
		Button(h, { variant: "outline", size: "sm" })
			.disabled(busy || draft.length >= MAX_AUTOMATION_PARALLEL_BRANCHES)
			.on("click", add())
			.children("Add child workflow"),
		paths?.add === undefined
			? null
			: Button(h, { variant: "outline", size: "sm" })
					.disabled(busy)
					.on("click", paths.add)
					.children("Add workflow path"),
	]
}
