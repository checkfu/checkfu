import { expect, it } from "vitest"
import { runResult, runSourceLabel } from "../src/automation-run-label.ts"

it("distinguishes catalog deliveries from a manual run and a generic signed webhook", () => {
	expect(runSourceLabel("manual", undefined)).toBe("On request")
	expect(runSourceLabel("manual", { source: "webhook" })).toBe("Signed webhook")
	expect(runSourceLabel("manual", { source: "github", event: "issues" })).toBe("GitHub · issues")
	expect(
		runSourceLabel("manual", {
			source: "webhook",
			catalog_source: "typeform",
			event: "form_response",
		}),
	).toBe("Typeform · form_response")
	expect(runSourceLabel("manual", { source: "webhook", catalog_source: "shopify" })).toBe("Shopify")
})

it("names a run whose Session waits for an answer as the Session does", () => {
	const run = { status: "started", error: null, first_turn: { status: "requires_action" } } as const
	expect(runResult(run)).toEqual(["Waiting on you", "yellow"])
})
