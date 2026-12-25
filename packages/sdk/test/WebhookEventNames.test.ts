import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import { AUTOMATION_PLATFORM_EVENTS, AutomationPlatformTrigger } from "../src/AutomationTriggers.ts"
import { WebhookEventSubscription } from "../src/Schemas.ts"

describe("session event names", () => {
	it("accepts the event stream's names where webhooks and platform triggers take an event", () => {
		const subscription = Schema.decodeUnknownSync(WebhookEventSubscription)
		expect(subscription("session.status_idle")).toBe("session.status_idled")
		expect(subscription("session.status_running")).toBe("session.status_run_started")
		expect(subscription("session.status_idled")).toBe("session.status_idled")
		expect(Schema.encodeSync(WebhookEventSubscription)("session.status_idled")).toBe(
			"session.status_idled",
		)
		expect(Schema.decodeSync(AutomationPlatformTrigger)({ event: "session.status_idle" })).toEqual({
			event: "session.status_idled",
		})
	})

	it("still accepts the two artifact events that nothing sends, and does not offer them", () => {
		for (const event of ["artifact.published", "artifact.unpublished"] as const) {
			expect(Schema.decodeSync(AutomationPlatformTrigger)({ event })).toEqual({ event })
			expect(AUTOMATION_PLATFORM_EVENTS).not.toContain(event)
		}
	})
})
