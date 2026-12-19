import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import { AutomationPlatformTrigger } from "../src/AutomationTriggers.ts"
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
})
