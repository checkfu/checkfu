import { WebhookFilters } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
	decodeWebhookFilters,
	encodeWebhookFilters,
	matchesWebhookFilters,
	webhookEventSubjects,
} from "../src/Webhook.ts"

const filtersOf = Schema.decodeUnknownSync(WebhookFilters)

const subjects = (event: Parameters<typeof webhookEventSubjects>[0]) => webhookEventSubjects(event)

describe("webhook filters", () => {
	it("stores no filters as an empty string and reads an unreadable value as none", () => {
		expect(encodeWebhookFilters({})).toBe("")
		expect(encodeWebhookFilters(filtersOf({ agent_ids: [] }))).toBe("")
		expect(decodeWebhookFilters("")).toEqual({})
		expect(decodeWebhookFilters("{not json")).toEqual({})
		expect(decodeWebhookFilters(encodeWebhookFilters(filtersOf({ session_ids: ["s1"] })))).toEqual({
			session_ids: ["s1"],
		})
	})

	it("names what an event is about from its resource and its own ids", () => {
		expect(subjects({ resource_type: "agent", resource_id: "a1" })).toEqual({
			agent_id: "a1",
			session_id: undefined,
			automation_id: undefined,
		})
		expect(
			subjects({
				resource_type: "session",
				resource_id: "s1",
				agent_id: "a2",
				automation_id: "m1",
			}),
		).toEqual({ agent_id: "a2", session_id: "s1", automation_id: "m1" })
	})

	it("needs an event to match every list that is set, and never matches a list an event does not touch", () => {
		const filters = encodeWebhookFilters(
			filtersOf({ agent_ids: ["a1"], automation_ids: ["m1", "m2"] }),
		)
		expect(
			matchesWebhookFilters(filters, { agent_id: "a1", session_id: "s1", automation_id: "m2" }),
		).toBe(true)
		expect(
			matchesWebhookFilters(filters, { agent_id: "a1", session_id: "s1", automation_id: "m3" }),
		).toBe(false)
		expect(
			matchesWebhookFilters(filters, {
				agent_id: undefined,
				session_id: undefined,
				automation_id: undefined,
			}),
		).toBe(false)
		expect(
			matchesWebhookFilters("", {
				agent_id: undefined,
				session_id: undefined,
				automation_id: undefined,
			}),
		).toBe(true)
	})
})
