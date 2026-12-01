import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AdmitMountedSessionDecision } from "../src/Session/AdmitMountedSession.decision.ts"

import {
	CheckArtifactDecision,
	CheckFileDecision,
	CheckMemoryStoreDecision,
	CheckMixedMountsDecision,
} from "./fixtures/MountedResourceGuard.ts"

const checks = [
	{
		name: "file",
		id: "file-admission-guard",
		decision: CheckFileDecision,
		rule: "TheAcceptedFileIsReadyAndMatchesItsContent",
		verdict: { _tag: "Bounded", reason: "command.resources was tried with up to 2 items" },
	},
	{
		name: "artifact or skill",
		id: "artifact-admission-guard",
		decision: CheckArtifactDecision,
		rule: "TheAcceptedArtifactIsActiveAtThePinnedVersion",
		verdict: { _tag: "Proved" },
	},
	{
		name: "memory store",
		id: "memory-admission-guard",
		decision: CheckMemoryStoreDecision,
		rule: "TheAcceptedMemoryStoreIsActive",
		verdict: { _tag: "Proved" },
	},
	{
		name: "file, artifact, skill and memory store together",
		id: "mixed-mount-admission-guard",
		decision: CheckMixedMountsDecision,
		rule: "MixedAdmissionRequiresEveryMount",
		verdict: { _tag: "Proved" },
	},
]

for (const { name, id, decision, rule, verdict } of checks) {
	it(
		`checks the production ${name} keys and refusal against a separate acceptance marker`,
		{ timeout: 60_000, tags: ["acceptance", id] },
		async ({ task }) => {
			const report = await Effect.runPromise(
				Prove.decisionReport(decision, {
					source: "./test/fixtures/MountedResourceGuard.ts",
				}).pipe(Effect.provide(NodeServices.layer)),
			)
			const description = Prove.renderDecision(report)
			Object.assign(task.meta, {
				admission: {
					rule,
					paths: report.paths,
					schema: report.schema,
					rules: report.rules.map(({ name, verdict }) => ({ name, verdict })),
				},
			})
			expect(report.accepted, description).toBe(true)
			if (id === "file-admission-guard" || id === "mixed-mount-admission-guard") {
				expect(report.unread, description).toEqual([])
			}
			expect(report.rules.find((entry) => entry.name === rule)?.verdict, description).toEqual(
				verdict,
			)
			for (const result of [report.schema, ...report.rules.map((entry) => entry.verdict)]) {
				expect(["Proved", "Bounded"], description).toContain(result._tag)
			}
		},
	)
}

it.runIf(process.env.CHECKFU_FULL_MOUNT_REPORT === "1")(
	"records the pinned solver standing for all mounted admission participants",
	async () => {
		const report = await Effect.runPromise(
			Prove.decisionReport(AdmitMountedSessionDecision, {
				source: "./src/Session/AdmitMountedSession.decision.ts",
			}).pipe(Effect.provide(NodeServices.layer)),
		)
		const description = Prove.renderDecision(report)
		Effect.runSync(Effect.logInfo(description))
		expect(report.accepted, description).toBe(true)
		expect(report.rules.map((rule) => rule.name)).toEqual(
			expect.arrayContaining([
				"EveryMountedFileIsReadyAndMatchesItsContent",
				"EveryMountedArtifactIsActiveAtThePinnedVersion",
				"EveryMountedMemoryStoreIsActive",
			]),
		)
		for (const verdict of [report.schema, ...report.rules.map((rule) => rule.verdict)]) {
			if (verdict._tag === "Unknown") {
				expect(verdict.reason, description).toBe("AdmitMountedSession has more than 4096 paths")
			} else {
				expect(["Proved", "Bounded"], description).toContain(verdict._tag)
			}
		}
	},
	240_000,
)
