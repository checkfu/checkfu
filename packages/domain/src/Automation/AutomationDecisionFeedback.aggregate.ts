import * as Domain from "@alchemy.run/domain"
import { AutomationNodeId, PositiveInt, ResourceId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const MAX_DECISION_EXAMPLES = 500

const Label = Schema.Struct({ run: PositiveInt, expected_exit: AutomationNodeId })

export const automationDecisionKey = (automation: string, node: string): string =>
	`${automation}:${node}`

export class AutomationDecisionLabeled extends Domain.Event(
	"automation_decision.labeled",
	Label.fields,
) {}

export class LabelAutomationDecision extends Domain.Command("LabelAutomationDecision", {
	input: { key: ResourceId, ...Label.fields },
	events: [AutomationDecisionLabeled],
	rejects: [],
}) {}

export class AutomationDecisionLabelsCleared extends Domain.Event(
	"automation_decision.labels_cleared",
	{},
) {}

export class ClearAutomationDecisionLabels extends Domain.Command("ClearAutomationDecisionLabels", {
	input: { key: ResourceId },
	events: [AutomationDecisionLabelsCleared],
	rejects: [],
}) {}

export class AutomationDecisionFeedback extends Domain.Aggregate("AutomationDecisionFeedback", {
	id: ResourceId,
	state: Schema.Struct({
		labels: Schema.Array(Label).check(Schema.isMaxLength(MAX_DECISION_EXAMPLES)),
	}),
	initial: { labels: [] },
	commands: [LabelAutomationDecision, ClearAutomationDecisionLabels],
	keyOf: (command) => command.key,
	decide: {
		LabelAutomationDecision: (state, { run, expected_exit }) =>
			state.labels.some((label) => label.run === run && label.expected_exit === expected_exit)
				? []
				: [new AutomationDecisionLabeled({ run, expected_exit })],
		ClearAutomationDecisionLabels: (state) =>
			state.labels.length === 0 ? [] : [new AutomationDecisionLabelsCleared()],
	},
	evolve: {
		"automation_decision.labeled": ({ labels }, { run, expected_exit }) => ({
			labels: [...labels.filter((label) => label.run !== run), { run, expected_exit }].slice(
				-MAX_DECISION_EXAMPLES,
			),
		}),
		"automation_decision.labels_cleared": () => ({ labels: [] }),
	},
}) {}

export class EraseAutomationDecisionLabels extends Domain.Rewrite("EraseAutomationDecisionLabels", {
	of: AutomationDecisionFeedback,
	delete: true,
}) {}
