import type * as Decision from "@alchemy.run/domain/Decision"
import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { ConfirmToolDecision } from "../src/Session/ConfirmTool.decision.ts"
import { PublishMcpToolResultDecision } from "../src/Session/PublishMcpToolResult.decision.ts"
import { RequestToolActionDecision } from "../src/Session/RequestToolAction.decision.ts"
import {
	decodeToolResult,
	isToolResultJson,
	toolResultImages,
	toolResultText,
} from "../src/Session/ReturnCustomToolResult.command.ts"
import { ReturnCustomToolResultDecision } from "../src/Session/ReturnCustomToolResult.decision.ts"
import { addToolUseId, removeToolUseId } from "../src/Session/SessionTypes.ts"

const verify = async ({
	decision,
	source,
	expected,
	acceptedInStory = false,
}: {
	readonly decision: Decision.Any
	readonly source: string
	readonly expected: ReadonlyArray<string>
	readonly acceptedInStory?: boolean
}) => {
	const report = await Effect.runPromise(
		Prove.decisionReport(decision, {
			source,
			opaque: [
				addToolUseId,
				removeToolUseId,
				decodeToolResult,
				isToolResultJson,
				toolResultText,
				toolResultImages,
			],
		}).pipe(Effect.provide(NodeServices.layer)),
	)
	const evidence = Prove.renderDecision(report)
	expect(Prove.decisionProved(report), evidence).toBe(true)
	if (acceptedInStory) {
		// The real Session story supplies valid JSON to the opaque decoder.
		expect(report.accepted, evidence).not.toBe(false)
	} else {
		expect(report.accepted, evidence).toBe(true)
	}
	expect(
		report.rules
			.filter((rule) => rule.kind === "decision")
			.map((rule) => rule.name)
			.toSorted(),
		evidence,
	).toEqual(expected)
}

it.each([
	{
		name: "tool confirmation",
		decision: ConfirmToolDecision,
		source: "./src/Session/ConfirmTool.decision.ts",
		expected: [
			"APartialAnswerReportsOnlyTheOutstandingCalls",
			"AnAnswerKeepsTheTurn",
			"AnAnswerMatchesItsSessionAndCall",
			"OnlyAPendingCallOfTheRunningTurnIsConfirmed",
		],
	},
	{
		name: "custom tool result",
		decision: ReturnCustomToolResultDecision,
		source: "./src/Session/ReturnCustomToolResult.decision.ts",
		acceptedInStory: true,
		expected: [
			"APartialAnswerReportsOnlyTheOutstandingCalls",
			"AResultKeepsTheTurn",
			"AResultMatchesItsSessionAndCall",
			"OnlyAPendingCallOfTheRunningTurnGetsAResult",
		],
	},
] as const)("proves $name answers only its own session and call", verify, 180_000)

it(
	"proves MCP tool results publish once for the authorized call",
	() =>
		verify({
			decision: PublishMcpToolResultDecision,
			source: "./src/Session/PublishMcpToolResult.decision.ts",
			expected: ["OnlyTheAuthorizedCallPublishesAResult"],
		}),
	180_000,
)

it(
	"proves a new tool action waits only in its own uninterrupted turn",
	() =>
		verify({
			decision: RequestToolActionDecision,
			source: "./src/Session/RequestToolAction.decision.ts",
			expected: ["ARequestWaitsInItsOwnTurn"],
		}),
	60_000,
)
