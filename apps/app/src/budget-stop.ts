import type { JsonSessionEvent } from "@checkfu/sdk/client"

export type BudgetStop = NonNullable<
	Extract<JsonSessionEvent, { readonly type: "session.status_idle" }>["budget_stop"]
>

const UNNAMED_WORKSPACE_BUDGET =
	"A workspace budget stopped it and no longer does. Send a message to continue."

/** What each limit says when no workspace budget is named, and what lets the work go on. */
const limits: Record<
	NonNullable<BudgetStop["limit"]> | "unknown",
	Record<BudgetStop["reason"], string>
> = {
	workspace: {
		limit_reached: UNNAMED_WORKSPACE_BUDGET,
		unpriced_request: UNNAMED_WORKSPACE_BUDGET,
	},
	automation_run: {
		limit_reached:
			"The workflow run's budget was reached. Raise the run budget on the automation whose run is spent, then rerun: a run keeps the budget it started with.",
		unpriced_request:
			"A request of unknown price ran under the workflow run's budget. Use a model with a known price or remove the run budget on the automation, then rerun.",
	},
	run: {
		limit_reached: "The run's own spend limit was reached. Send a message to continue without it.",
		unpriced_request:
			"The run has a spend limit, and its next request has no known price. Send a message to continue without the limit.",
	},
	session: {
		limit_reached:
			"The session's spend limit was reached. Raise the limit, then send a message to continue.",
		unpriced_request:
			"A request of unknown price ran under the session's spend limit. Remove the limit, then send a message to continue.",
	},
	parent_session: {
		limit_reached:
			"A spend limit of the session that started this one was reached. Continue in that session, with a higher limit if it is the session's own.",
		unpriced_request:
			"A request of unknown price ran under a spend limit of the session that started this one. Continue in that session, without the limit if it is the session's own.",
	},
	// Events that older servers wrote.
	unknown: {
		limit_reached:
			"A spend limit of this session, its run or its parent session was reached. Raise the session's limit, or start a new run.",
		unpriced_request: "A request of unknown price ran under this session's spend limit.",
	},
}

/** Which limit stopped a turn, and what lets the work go on. */
export const budgetStopDescription = ({ reason, budget, limit }: BudgetStop): string => {
	if (budget === null) {
		return limits[limit ?? "unknown"][reason]
	}
	const named = `The ${budget.scope_kind} budget “${budget.name}”`
	return `${
		reason === "limit_reached"
			? `${named} reached its hard limit.`
			: `${named} stopped it: a request of unknown price settled under it this window.`
	} An admin can raise its limit or pause it on the Budgets page. Then send a message to continue.`
}
