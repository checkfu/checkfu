import { describe, expect, it } from "@effect/vitest"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { CreateWebhookEndpoint } from "../src/Webhook/CreateWebhookEndpoint.command.ts"
import {
	MAX_WEBHOOK_DESCRIPTION_LENGTH,
	MAX_WEBHOOK_URL_LENGTH,
	WEBHOOK_EVENT_FILTERS_MAX_LENGTH,
	WEBHOOK_SECRET_SALT_MAX_LENGTH,
} from "../src/Webhook/WebhookTypes.ts"

const valid = {
	_tag: "CreateWebhookEndpoint",
	webhook_id: "wh_bounds",
	url: "https://example.com/hook",
	description: "",
	event_types: "*",
	secret_salt: "salt",
}

const accepts = (input: Record<string, string>) =>
	Exit.isSuccess(Schema.decodeUnknownExit(CreateWebhookEndpoint)(input))

const url = (length: number) => {
	const prefix = "https://example.com/"
	return prefix + "a".repeat(length - prefix.length)
}

describe("a webhook endpoint's fields carry the API's bounds into the domain", () => {
	it.each([
		["url", MAX_WEBHOOK_URL_LENGTH, url],
		["description", MAX_WEBHOOK_DESCRIPTION_LENGTH, (n: number) => "d".repeat(n)],
		["event_types", WEBHOOK_EVENT_FILTERS_MAX_LENGTH, (n: number) => "e".repeat(n)],
		["secret_salt", WEBHOOK_SECRET_SALT_MAX_LENGTH, (n: number) => "s".repeat(n)],
	] as const)("%s holds %i characters and refuses one more", (field, max, of) => {
		expect(accepts({ ...valid, [field]: of(max) })).toBe(true)
		expect(accepts({ ...valid, [field]: of(max + 1) })).toBe(false)
	})
})
