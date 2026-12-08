import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	AutomationDraft,
	AutomationDraftDiscarded,
	AutomationDraftPublished,
	AutomationDraftRestored,
	AutomationDraftSaved,
} from "../src/Automation/AutomationDraft.aggregate.ts"
import { DiscardAutomationDraftDecision } from "../src/Automation/DiscardAutomationDraft.decision.ts"
import { isUsableGraphWithDefaults } from "../src/Automation/Graph.ts"
import {
	PublishAutomationDraftDecision,
	PublishAutomationDraftWithAgentDecision,
	PublishAutomationDraftWithEnvironmentDecision,
	PublishAutomationDraftWithDefaultsDecision,
} from "../src/Automation/PublishAutomationDraft.decision.ts"
import { RestoreAutomationDraftDecision } from "../src/Automation/RestoreAutomationDraft.decision.ts"
import { SaveAutomationDraftDecision } from "../src/Automation/SaveAutomationDraft.decision.ts"
import {
	differsFromScheduleFields,
	isUsableAutomationSchedule,
} from "../src/Automation/Schedule.ts"

const saveSource = new URL("../src/Automation/SaveAutomationDraft.decision.ts", import.meta.url)
const restoreSource = new URL(
	"../src/Automation/RestoreAutomationDraft.decision.ts",
	import.meta.url,
)
const discardSource = new URL(
	"../src/Automation/DiscardAutomationDraft.decision.ts",
	import.meta.url,
)
const publishSource = new URL(
	"../src/Automation/PublishAutomationDraft.decision.ts",
	import.meta.url,
)
const opaque = [isUsableGraphWithDefaults, isUsableAutomationSchedule, differsFromScheduleFields]
const publicationRules = [
	"OnlyTheOwnerCanPublishTheCurrentDraft",
	"PublishingUsesTheSavedWorkflow",
	"PublishingAdvancesTheLiveRevisionAndConsumesTheDraftTogether",
]
const agentRule = "PublishingWithAnAgentPinsAnActiveVersionInItsWorkspace"
const environmentRule = "PublishingWithAnEnvironmentPinsAnActiveEnvironmentInItsWorkspace"

it.live(
	"proves that sealing preserves the draft revision fence",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(AutomationDraft, {
				source: new URL("../src/Automation/AutomationDraft.aggregate.ts", import.meta.url),
				suggest: false,
			})
			const description = Prove.render(report)
			expect(report.initial, description).toBe(true)
			expect(report.commands, description).toMatchObject([
				{ command: "SealAutomationDraft", accepted: true, schema: { _tag: "Proved" } },
			])
			expect(report.outside, description).toEqual([
				AutomationDraftSaved.tag,
				AutomationDraftRestored.tag,
				AutomationDraftDiscarded.tag,
				AutomationDraftPublished.tag,
			])
			expect(report.transitions.map(({ name }) => name)).toEqual([
				"DraftChangesAdvanceItsRevisionOnce",
				"AnExistingDraftKeepsItsBaseRevision",
				"ASealedDraftStaysSealed",
			])
			for (const transition of report.transitions) {
				expect(transition.commands, description).toMatchObject([
					{ command: "SealAutomationDraft", verdict: { _tag: "Proved" } },
				])
			}
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(report.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	10_000,
)

it.each([
	{
		decision: SaveAutomationDraftDecision,
		source: saveSource,
		rules: [
			"OnlyTheOwnerCanSaveTheCurrentDraft",
			"AStoredDraftStartsFromTheCurrentLiveRevision",
			"SavingRecordsTheSubmittedWorkflow",
		],
	},
	{
		decision: RestoreAutomationDraftDecision,
		source: restoreSource,
		rules: [
			"OnlyTheOwnerCanRestoreIntoTheCurrentEmptyDraft",
			"RestoringStartsADraftFromAnEarlierRevisionOfTheLiveWorkflow",
			"RestoringRecordsTheSelectedWorkflow",
		],
	},
	{
		decision: DiscardAutomationDraftDecision,
		source: discardSource,
		rules: ["OnlyTheOwnerCanDiscardTheCurrentDraft"],
	},
	{
		decision: PublishAutomationDraftDecision,
		source: publishSource,
		rules: publicationRules,
	},
	{
		decision: PublishAutomationDraftWithAgentDecision,
		source: publishSource,
		rules: [...publicationRules, agentRule],
	},
	{
		decision: PublishAutomationDraftWithEnvironmentDecision,
		source: publishSource,
		rules: [...publicationRules, environmentRule],
	},
	{
		decision: PublishAutomationDraftWithDefaultsDecision,
		source: publishSource,
		rules: [...publicationRules, agentRule, environmentRule],
	},
])(
	"proves the workspace and revision gates for $decision.decisionName",
	async ({ decision, source, rules }) => {
		const report = await Effect.runPromise(
			Prove.decisionReport(decision, {
				source,
				opaque,
			}).pipe(Effect.provide(NodeServices.layer)),
		)
		const description = Prove.renderDecision(report)
		if (source !== publishSource) {
			expect(report.accepted, description).toBe(true)
		}
		expect(Prove.decisionProved(report), description).toBe(true)
		// The API tests cover an accepted publication and the Unicode length checks.
		for (const unchecked of report.unkept) {
			expect(unchecked, description).toMatch(
				/AutomationDraft state\.definition\.(name|description).*code points/u,
			)
		}
		expect(report.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name)).toEqual(
			rules,
		)
		expect(report.agreement.compared).toBeGreaterThan(0)
		expect(report.agreement.differs).toEqual([])
	},
	900_000,
)
