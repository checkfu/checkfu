import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { isUsableSchedule, upcomingOccurrences } from "../../src/Automation/Schedule.ts"
import { UpdateAutomationDecision } from "../../src/Automation/UpdateAutomation.decision.ts"

it.live("probe", () =>
	Effect.gen(function* () {
		const t = Date.now()
		const r = yield* Prove.decisionReport(UpdateAutomationDecision, {
			source: new URL("../../src/Automation/UpdateAutomation.decision.ts", import.meta.url),
			opaque: [isUsableSchedule, upcomingOccurrences],
		})
		console.error(`[PROBE] ${Date.now() - t}ms paths=${r.paths} proved=${r.rules.filter((x) => x.verdict._tag === "Proved").length}/${r.rules.length} schema=${r.schema._tag}`)
	}).pipe(Effect.provide(NodeServices.layer)), 3_600_000)
