import { describe, expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { afterEach, vi } from "vitest"
import { Checkfu } from "../src/Checkfu.ts"
import { CheckfuClient } from "../src/Client.ts"
import type { CheckfuClientService } from "../src/Client.ts"
import { CheckfuConfigError } from "../src/Errors.ts"
import {
	WebhookEventEnvelope,
	WebhookVerificationError,
	unwrapWebhookEvent,
	verifyWebhookSignature,
} from "../src/WebhookVerification.ts"

const utf8 = new TextEncoder()

const signBytes = async (
	secret: string,
	id: string,
	timestamp: number,
	body: Uint8Array,
): Promise<string> => {
	const raw = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret
	const binary = atob(raw)
	const keyBytes = new Uint8Array(binary.length)
	for (let i = 0; i < binary.length; i++) {
		keyBytes[i] = binary.charCodeAt(i)
	}
	const key = await crypto.subtle.importKey(
		"raw",
		keyBytes,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	)
	const prefix = utf8.encode(`${id}.${timestamp}.`)
	const signed = new Uint8Array(new ArrayBuffer(prefix.byteLength + body.byteLength))
	signed.set(prefix, 0)
	signed.set(body, prefix.byteLength)
	const mac = await crypto.subtle.sign("HMAC", key, signed)
	let encoded = ""
	for (const byte of new Uint8Array(mac)) {
		encoded += String.fromCharCode(byte)
	}
	return `v1,${btoa(encoded)}`
}

const sign = (secret: string, id: string, timestamp: number, body: string): Promise<string> =>
	signBytes(secret, id, timestamp, utf8.encode(body))

const SECRET_A = `whsec_${btoa("checkfu-webhook-test-secret-alpha-01")}`
const SECRET_B = `whsec_${btoa("checkfu-webhook-test-secret-beta-002")}`

describe("SDK WebhookVerification", () => {
	it("preserves session and workspace details in verified deliveries", async () => {
		const now = 1_770_000_000
		const unwrap = async (data: unknown) => {
			const payload = {
				type: "event",
				id: "evt_session",
				created_at: "2026-02-02T00:00:00.000Z",
				data,
			}
			const body = JSON.stringify(payload)
			return unwrapWebhookEvent(
				body,
				{
					"webhook-id": payload.id,
					"webhook-timestamp": String(now),
					"webhook-signature": await sign(SECRET_A, payload.id, now, body),
				},
				{ secret: SECRET_A, nowSeconds: now },
			)
		}
		const fork = { type: "session.forked", id: "sess_copy", forked_from_session_id: "sess_source" }
		for (const data of [
			{ type: "workspace.checkpoint", id: "sess_1", turn: 3 },
			{ type: "session.status_run_started", id: "sess_1", turn: 3 },
			{ type: "session.status_idled", id: "sess_1", turn: 3 },
			{ type: "session.status_idled", id: "sess_1" },
			{ type: "session.outputs_recorded", id: "sess_1", turn: 3 },
			{ type: "session.status_terminated", id: "sess_1" },
			{ type: "workspace.restored", id: "sess_1", commit_id: "new", restored_from: "old" },
			fork,
			{ ...fork, at_seq: 0 },
			{
				type: "model.retiring",
				id: "agent_1",
				model: "openai/gpt-4o",
				retires_on: "2027-01-14",
				replaced_by: "openai/gpt-6-luna",
			},
			{ type: "webhook.disabled", id: "whe_1", reason: "redirect" },
		]) {
			const event = await unwrap({ ...data, extra: "ignored" })
			expect(event.data).toStrictEqual(data)
			expect(Schema.decodeUnknownSync(WebhookEventEnvelope)(event).data).toStrictEqual(data)
		}
		for (const data of [
			{ type: "workspace.checkpoint", id: "sess_1", turn: "3" },
			{ type: "session.status_idled", id: "sess_1", turn: "3" },
			{ type: "workspace.restored", id: "sess_1", commit_id: "new" },
			{ ...fork, at_seq: -1 },
			{ type: "model.retiring", id: "agent_1", model: "openai/gpt-4o" },
			{ type: "webhook.disabled", id: "whe_1" },
		]) {
			await expect(unwrap(data)).rejects.toBeInstanceOf(WebhookVerificationError)
		}
	})

	it("returns a signed event of a type this SDK does not know, with its data as sent", async () => {
		const now = 1_770_000_000
		const future = {
			type: "event",
			id: "evt_future_1",
			created_at: "2026-02-02T00:00:00.000Z",
			data: { type: "session.future_update", id: "sess_1", details: { total: 2 } },
		}
		const body = JSON.stringify({ ...future, extra: "dropped" })
		const headers = {
			"webhook-id": future.id,
			"webhook-timestamp": String(now),
			"webhook-signature": await sign(SECRET_A, future.id, now, body),
		}
		const verify = { secret: SECRET_A, nowSeconds: now }
		await expect(unwrapWebhookEvent(body, headers, verify)).resolves.toEqual(future)
		await expect(unwrapWebhookEvent(`${body} `, headers, verify)).rejects.toThrow(/signature/)
		const malformedKnown = JSON.stringify({ ...future, data: { type: "webhook.test" } })
		await expect(
			unwrapWebhookEvent(
				malformedKnown,
				{
					...headers,
					"webhook-signature": await sign(SECRET_A, future.id, now, malformedKnown),
				},
				verify,
			),
		).rejects.toBeInstanceOf(WebhookVerificationError)
	})

	it("keeps the identity of an inbound channel's newly linked sender", async () => {
		const now = 1_800_000_000
		const linked = {
			type: "event",
			id: "evt_inbound_channel_2",
			created_at: "2026-02-02T00:00:00.000Z",
			data: {
				type: "inbound_channel.identity_created",
				id: "inc_0123456789abcdef01234567",
				identity_id: "chi_0123456789abcdef",
			},
		}
		const unwrap = async (data: unknown) => {
			const body = JSON.stringify({ ...linked, data })
			return unwrapWebhookEvent(
				body,
				{
					"webhook-id": linked.id,
					"webhook-timestamp": String(now),
					"webhook-signature": await sign(SECRET_A, linked.id, now, body),
				},
				{ secret: SECRET_A, nowSeconds: now },
			)
		}
		await expect(unwrap({ ...linked.data, sender: "left out" })).resolves.toEqual(linked)
		const { identity_id: _, ...unnamed } = linked.data
		await expect(unwrap(unnamed)).rejects.toBeInstanceOf(WebhookVerificationError)
	})

	it("keeps the reason and conversation of an inbound channel delivery failure", async () => {
		const now = 1_800_000_000
		const failed = {
			type: "event",
			id: "evt_inbound_channel_1",
			created_at: "2026-02-02T00:00:00.000Z",
			data: {
				type: "inbound_channel.delivery_failed",
				id: "inc_0123456789abcdef01234567",
				reason: "reply_refused",
				conversation_id: "chc_0123456789abcdef0123456789abcdef0123456789abcdef",
			},
		}
		const unwrap = async (event: unknown) => {
			const body = JSON.stringify(event)
			return unwrapWebhookEvent(
				body,
				{
					"webhook-id": failed.id,
					"webhook-timestamp": String(now),
					"webhook-signature": await sign(SECRET_A, failed.id, now, body),
				},
				{ secret: SECRET_A, nowSeconds: now },
			)
		}
		await expect(unwrap({ ...failed, data: { ...failed.data, text: "dropped" } })).resolves.toEqual(
			failed,
		)
		const { conversation_id: _, ...unstored } = failed.data
		await expect(unwrap({ ...failed, data: unstored })).resolves.toEqual({
			...failed,
			data: unstored,
		})
		const { reason: __, ...unexplained } = failed.data
		await expect(unwrap({ ...failed, data: unexplained })).rejects.toBeInstanceOf(
			WebhookVerificationError,
		)
	})

	it("verifies and unwraps valid Standard Webhooks payloads including vault_id and automation_id", async () => {
		const now = 1_770_000_000
		const body = JSON.stringify({
			type: "event",
			id: "evt_vault_credential_vcrd_1_1",
			created_at: "2026-02-02T00:00:00.000Z",
			data: {
				type: "vault_credential.created",
				id: "vcrd_1",
				vault_id: "vlt_1",
			},
		})
		const sig = await sign(SECRET_A, "evt_vault_credential_vcrd_1_1", now, body)
		const headers = new Headers({
			"Webhook-Id": "evt_vault_credential_vcrd_1_1",
			"Webhook-Timestamp": String(now),
			"Webhook-Signature": sig,
		})

		expect(
			await verifyWebhookSignature(body, headers, { secret: SECRET_A, nowSeconds: now + 30 }),
		).toBe(true)

		const unwrapped = await unwrapWebhookEvent(utf8.encode(body), headers, {
			secret: SECRET_A,
			nowSeconds: now + 30,
		})
		expect(unwrapped).toEqual({
			type: "event",
			id: "evt_vault_credential_vcrd_1_1",
			created_at: "2026-02-02T00:00:00.000Z",
			data: {
				type: "vault_credential.created",
				id: "vcrd_1",
				vault_id: "vlt_1",
			},
		})
	})

	it("accepts either signature during dual-secret rotation grace periods", async () => {
		const now = 1_770_000_000
		const body = JSON.stringify({
			type: "event",
			id: "evt_automation_auto_1_4",
			created_at: "2026-02-02T00:00:00.000Z",
			data: {
				type: "automation_run.started",
				id: "arun_1",
				automation_id: "auto_1",
			},
		})
		const sigA = await sign(SECRET_A, "evt_automation_auto_1_4", now, body)
		const sigB = await sign(SECRET_B, "evt_automation_auto_1_4", now, body)
		const headers = {
			"webhook-id": "evt_automation_auto_1_4",
			"webhook-timestamp": String(now),
			"webhook-signature": `${sigB} ${sigA}`,
		}

		expect(await verifyWebhookSignature(body, headers, { secret: SECRET_A, nowSeconds: now })).toBe(
			true,
		)
		const unwrapped = await unwrapWebhookEvent(body, headers, {
			secret: SECRET_B,
			nowSeconds: now,
		})
		expect(unwrapped.data.type).toBe("automation_run.started")
		expect(unwrapped.data.automation_id).toBe("auto_1")
	})

	it("rejects tampered payloads, mismatched secrets, and expired timestamps", async () => {
		const now = 1_770_000_000
		const body = JSON.stringify({
			type: "event",
			id: "evt_webhook_whe_1_1",
			created_at: "2026-02-02T00:00:00.000Z",
			data: { type: "webhook.test", id: "whe_1" },
		})
		const sig = await sign(SECRET_A, "evt_webhook_whe_1_1", now, body)
		const headers = {
			"webhook-id": "evt_webhook_whe_1_1",
			"webhook-timestamp": String(now),
			"webhook-signature": sig,
		}

		expect(await verifyWebhookSignature(body, headers, { secret: SECRET_B, nowSeconds: now })).toBe(
			false,
		)
		expect(
			await verifyWebhookSignature(`${body} `, headers, { secret: SECRET_A, nowSeconds: now }),
		).toBe(false)
		expect(
			await verifyWebhookSignature(body, headers, {
				secret: SECRET_A,
				nowSeconds: now + 301,
			}),
		).toBe(false)
		await expect(
			unwrapWebhookEvent(body, headers, { secret: SECRET_A, nowSeconds: now + 301 }),
		).rejects.toThrow(/Expired webhook timestamp/)

		for (const badOptions of [
			{ secret: SECRET_A, nowSeconds: Number.NaN },
			{ secret: SECRET_A, nowSeconds: Number.POSITIVE_INFINITY },
			{ secret: SECRET_A, nowSeconds: now, toleranceSeconds: Number.NaN },
			{ secret: SECRET_A, nowSeconds: now, toleranceSeconds: Number.POSITIVE_INFINITY },
			{ secret: SECRET_A, nowSeconds: now, toleranceSeconds: -1 },
		]) {
			expect(await verifyWebhookSignature(body, headers, badOptions)).toBe(false)
		}
	})

	it("authenticates exact raw Uint8Array bytes without UTF-8 BOM stripping or replacement normalization", async () => {
		const now = 1_770_000_000
		const json = JSON.stringify({
			type: "event",
			id: "evt_raw_bytes_1",
			created_at: "2026-02-02T00:00:00.000Z",
			data: { type: "webhook.test", id: "whe_1" },
		})
		const jsonBytes = utf8.encode(json)
		const withBom = new Uint8Array(3 + jsonBytes.byteLength)
		withBom.set([0xef, 0xbb, 0xbf], 0)
		withBom.set(jsonBytes, 3)

		const sigWithoutBom = await signBytes(SECRET_A, "evt_raw_bytes_1", now, jsonBytes)
		expect(
			await verifyWebhookSignature(
				withBom,
				{
					"webhook-id": "evt_raw_bytes_1",
					"webhook-timestamp": String(now),
					"webhook-signature": sigWithoutBom,
				},
				{ secret: SECRET_A, nowSeconds: now },
			),
		).toBe(false)

		const sigWithBom = await signBytes(SECRET_A, "evt_raw_bytes_1", now, withBom)
		expect(
			await verifyWebhookSignature(
				withBom,
				{
					"webhook-id": "evt_raw_bytes_1",
					"webhook-timestamp": String(now),
					"webhook-signature": sigWithBom,
				},
				{ secret: SECRET_A, nowSeconds: now },
			),
		).toBe(true)

		const invalidUtf8 = new Uint8Array([0x7b, 0xff, 0x7d])
		const sigInvalidRaw = await signBytes(SECRET_A, "evt_raw_bytes_2", now, invalidUtf8)
		const sigReplaced = await sign(
			SECRET_A,
			"evt_raw_bytes_2",
			now,
			new TextDecoder().decode(invalidUtf8),
		)
		expect(
			await verifyWebhookSignature(
				invalidUtf8,
				{
					"webhook-id": "evt_raw_bytes_2",
					"webhook-timestamp": String(now),
					"webhook-signature": sigInvalidRaw,
				},
				{ secret: SECRET_A, nowSeconds: now },
			),
		).toBe(true)
		expect(
			await verifyWebhookSignature(
				invalidUtf8,
				{
					"webhook-id": "evt_raw_bytes_2",
					"webhook-timestamp": String(now),
					"webhook-signature": sigReplaced,
				},
				{ secret: SECRET_A, nowSeconds: now },
			),
		).toBe(false)
	})
})

describe("client.webhooks", () => {
	const now = Math.floor(Date.now() / 1000)
	const event = {
		type: "event",
		id: "evt_client_1",
		created_at: "2026-02-02T00:00:00.000Z",
		data: { type: "webhook.test", id: "whe_1" },
	}
	const body = JSON.stringify(event)
	const signed = async (secret: string, timestamp = now) => ({
		"webhook-id": event.id,
		"webhook-timestamp": String(timestamp),
		"webhook-signature": await sign(secret, event.id, timestamp, body),
	})
	const base = { apiKey: "ck_test", baseURL: "https://api.example.test" }
	const withEffectClient = <A, E>(
		config: Parameters<typeof CheckfuClient.layerFetch>[0],
		use: (client: CheckfuClientService) => Effect.Effect<A, E>,
		env: Record<string, string> = {},
	) =>
		Effect.runPromiseExit(
			Effect.flatMap(CheckfuClient, use).pipe(
				Effect.provide(
					CheckfuClient.layerFetch(config).pipe(
						Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
					),
				),
			),
		)

	afterEach(() => {
		vi.unstubAllEnvs()
	})

	it("unwraps with the secret from client options in both clients", async () => {
		const headers = await signed(SECRET_A)
		const client = new Checkfu({ ...base, webhookSecret: SECRET_A })
		try {
			await expect(client.webhooks.unwrap(body, headers)).resolves.toEqual(event)
			await expect(client.webhooks.verifySignature(body, headers)).resolves.toBe(true)
			const other = client.withOptions({ maxRetries: 0 })
			await expect(other.webhooks.unwrap(body, headers)).resolves.toEqual(event)
			await other.close()
		} finally {
			await client.close()
		}
		const exit = await withEffectClient({ ...base, webhookSecret: SECRET_A }, (effect) =>
			effect.webhooks.unwrap(body, headers),
		)
		expect(exit).toEqual(Exit.succeed(event))
	})

	it("reads CHECKFU_WEBHOOK_SECRET when no option is set, and a call can override it", async () => {
		vi.stubEnv("CHECKFU_WEBHOOK_SECRET", SECRET_A)
		const headers = await signed(SECRET_A)
		const client = new Checkfu(base)
		try {
			await expect(client.webhooks.unwrap(body, headers)).resolves.toEqual(event)
			await expect(
				client.webhooks.unwrap(body, await signed(SECRET_B), { secret: SECRET_B }),
			).resolves.toEqual(event)
		} finally {
			await client.close()
		}
		const exit = await withEffectClient(base, (effect) => effect.webhooks.unwrap(body, headers), {
			CHECKFU_WEBHOOK_SECRET: SECRET_A,
		})
		expect(exit).toEqual(Exit.succeed(event))
	})

	it("fails with a configuration error when no secret is configured", async () => {
		vi.stubEnv("CHECKFU_WEBHOOK_SECRET", "")
		const headers = await signed(SECRET_A)
		const client = new Checkfu(base)
		try {
			await expect(client.webhooks.unwrap(body, headers)).rejects.toBeInstanceOf(CheckfuConfigError)
			await expect(client.webhooks.verifySignature(body, headers)).rejects.toThrow(
				/CHECKFU_WEBHOOK_SECRET/,
			)
		} finally {
			await client.close()
		}
		const exit = await withEffectClient(base, (effect) => effect.webhooks.unwrap(body, headers))
		expect(Exit.isFailure(exit) && Exit.findErrorOption(exit)).toMatchObject({
			value: { _tag: "CheckfuConfigError" },
		})
	})

	it.each([
		{ name: "a body the web framework already parsed", given: event },
		{ name: "an ArrayBuffer", given: new TextEncoder().encode(body).buffer },
	])("asks for the raw body when given $name", async ({ given }) => {
		const parsed = given as unknown as string
		const headers = await signed(SECRET_A)
		const refusal = {
			_tag: "CheckfuConfigError",
			message: expect.stringMatching(/as it was received: a string or a Uint8Array/),
		}
		const client = new Checkfu({ ...base, webhookSecret: SECRET_A })
		try {
			await expect(client.webhooks.unwrap(parsed, headers)).rejects.toMatchObject(refusal)
			await expect(client.webhooks.verifySignature(parsed, headers)).rejects.toMatchObject(refusal)
		} finally {
			await client.close()
		}
		const config = { ...base, webhookSecret: SECRET_A }
		const exits: ReadonlyArray<Exit.Exit<unknown, CheckfuConfigError | WebhookVerificationError>> =
			[
				await withEffectClient(config, (effect) => effect.webhooks.unwrap(parsed, headers)),
				await withEffectClient(config, (effect) =>
					effect.webhooks.verifySignature(parsed, headers),
				),
			]
		for (const exit of exits) {
			expect(Exit.isFailure(exit) && Exit.findErrorOption(exit)).toMatchObject({ value: refusal })
		}
	})

	it("rejects a bad signature or an expired timestamp", async () => {
		const client = new Checkfu({ ...base, webhookSecret: SECRET_A })
		try {
			await expect(client.webhooks.unwrap(body, await signed(SECRET_B))).rejects.toBeInstanceOf(
				WebhookVerificationError,
			)
			const good = await signed(SECRET_A)
			for (const [reason, headers, options] of [
				[/^Invalid webhook signature\./u, await signed(SECRET_B), {}],
				[/^Expired webhook timestamp/u, await signed(SECRET_A, now - 301), {}],
				[/^Missing webhook header\. .*webhook-signature/u, {}, {}],
				[/^Invalid webhook signing secret\./u, good, { secret: "whsec_" }],
			] as const) {
				await expect(client.webhooks.unwrap(body, headers, options)).rejects.toThrow(reason)
			}
			await expect(
				client.webhooks.unwrap(body, await signed(SECRET_A, now - 301), {
					toleranceSeconds: 600,
				}),
			).resolves.toEqual(event)
		} finally {
			await client.close()
		}
		const bad = await signed(SECRET_B)
		const exit = await withEffectClient({ ...base, webhookSecret: SECRET_A }, (effect) =>
			effect.webhooks.unwrap(body, bad),
		)
		expect(Exit.isFailure(exit) && Exit.findErrorOption(exit)).toMatchObject({
			value: { _tag: "WebhookVerificationError" },
		})
	})
})
