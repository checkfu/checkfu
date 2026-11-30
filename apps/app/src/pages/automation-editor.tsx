import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { space } from "@checkfu/ui/tokens.stylex"
import { Callout } from "@checkfu/ui/callout"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import type * as React from "react"
import { AutomationForm } from "./automation-form.tsx"
import { refreshMissingFiles } from "../automation-file-refresh.ts"
import { saveAutomationEdit } from "../automation-edit.ts"
import type { AutomationEditReview } from "../automation-edit.ts"
import { draftOf, rebaseDraft } from "../automation-draft.ts"
import type { AutomationDraft } from "../automation-draft.ts"
import { ActionReceipt } from "../action-receipt.tsx"
import { useAction } from "../use-action.ts"

const styles = stylex.create({
	notice: {
		marginBottom: space.xl,
		maxWidth: "42rem",
	},
	list: {
		marginTop: space.md,
		display: "flex",
		flexDirection: "column",
		rowGap: space.xs,
	},
	item: {
		overflowWrap: "break-word",
	},
})

interface Edit {
	readonly base: JsonAutomation
	readonly draft: AutomationDraft
	readonly review?: AutomationEditReview
}

const invalidates = [["automations"]] as const

export function AutomationEditor({
	initial,
	onClose,
}: {
	readonly initial: JsonAutomation
	readonly onClose: () => void
}): React.JSX.Element {
	const [edit, setEdit] = useState<Edit>(() => ({ base: initial, draft: draftOf(initial) }))
	const queryClient = useQueryClient()
	const save = useAction(
		async (base: JsonAutomation, submitted: AutomationDraft) => {
			try {
				return await saveAutomationEdit(base, submitted)
			} catch (error) {
				await refreshMissingFiles(error, submitted, queryClient)
				throw error
			}
		},
		{
			invalidates,
			then: (review, base, submitted) => {
				if (review === undefined) {
					onClose()
					return
				}
				setEdit({
					base: review.latest,
					draft: rebaseDraft(draftOf(base), submitted, draftOf(review.latest)),
					review,
				})
			},
		},
	)
	return (
		<>
			{edit.review === undefined ? null : (
				<Callout tone="error" xstyle={styles.notice}>
					{edit.review.conflicts.length === 0 ? (
						<p>The automation changed again while saving. Your edits are still here.</p>
					) : (
						<>
							<p>
								These fields changed while you were editing. Review the latest values before saving
								your edits.
							</p>
							<ul {...stylex.props(styles.list)}>
								{edit.review.conflicts.map(({ label, value }) => (
									<li key={label} {...stylex.props(styles.item)}>
										<strong>{label}</strong>{" "}
										<span {...stylex.props(ui.preserveLines)}>{value || "None"}</span>
									</li>
								))}
							</ul>
						</>
					)}
				</Callout>
			)}
			<ActionReceipt
				receipt={save.receipt}
				onVisible={async () => {
					await save.confirmReceipt()
					onClose()
				}}
			/>
			<AutomationForm
				saved={draftOf(edit.base)}
				draft={edit.draft}
				onChange={(update) =>
					setEdit((current) => ({
						...current,
						draft: typeof update === "function" ? update(current.draft) : update,
					}))
				}
				submitLabel={edit.review === undefined ? "Save" : "Save my edits"}
				pending={save.blocked}
				error={save.receipt === undefined ? save.error : undefined}
				onSubmit={(submitted) => save.run(edit.base, submitted)}
				onCancel={onClose}
			/>
		</>
	)
}
