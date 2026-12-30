import { createHmac } from "node:crypto"
import { createServer } from "node:http"
import { expect, it } from "vitest"
import type { JsonObject } from "effect/Schema"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const token = "xoxb-local-channel-token"
const secret = "local-slack-signed-channel-fixture"
const team = "T123ABC456"
const application = "A123ABC456"
const bot = "U23456789"
const space = "D024BE91L"
const root = "1355517523.000005"
const person = { user: "U123ABC456", channel: space }
const stranger = { user: "U987ZYX654", channel: "D987ZYX65" }
const longReply = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}`

function message(id: string, text: string, ts: string, thread?: string, from = person) {
	return {
		type: "event_callback",
		team_id: team,
		api_app_id: application,
		is_ext_shared_channel: false,
		event_id: id,
		authorizations: [{ team_id: team, user_id: bot, is_bot: true, is_enterprise_install: false }],
		event: {
			type: "message",
			channel_type: "im",
			...from,
			text,
			ts,
			...(thread === undefined ? {} : { thread_ts: thread }),
		},
	}
}

const sign = (body: string) => {
	const seconds = String(Math.floor(Date.now() / 1000))
	const signature = createHmac("sha256", secret).update(`v0:${seconds}:`).update(body).digest("hex")
	return {
		"x-slack-signature": `v0=${signature}`,
		"x-slack-request-timestamp": seconds,
		"content-type": "application/json",
	}
}

it(
	"routes every signed Slack DM of an installation through a bound Vault credential and isolates Sessions by person and thread",
	{
		timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000,
		tags: ["acceptance"],
	},
	async ({ signal }) => {
		const calls: Array<{
			path: string
			credential: string | undefined
			channel: string | null
			thread: string | null
			text: string | null
		}> = []
		let throttled = 0
		const vendor = createServer((request, response) => {
			const url =
				typeof request.headers["x-fixture-provider-url"] === "string"
					? new URL(request.headers["x-fixture-provider-url"])
					: null
			if (url?.origin !== "https://slack.com" || request.method !== "POST") {
				response.writeHead(400).end()
				return
			}
			request.setEncoding("utf8")
			let body = ""
			request.on("data", (chunk: string) => {
				body += chunk
			})
			request.on("end", () => {
				const form = new URLSearchParams(body)
				if (form.get("text") === "Reply to throttle once" && throttled === 0) {
					throttled++
					response.writeHead(429, { "retry-after": "1" }).end()
					return
				}
				calls.push({
					path: url.pathname,
					credential: request.headers.authorization,
					channel: form.get("channel"),
					thread: form.get("thread_ts"),
					text: form.get("text"),
				})
				const receipt =
					request.headers.authorization !== `Bearer ${token}`
						? { ok: false }
						: url.pathname === "/api/auth.test"
							? {
									ok: true,
									team_id: team,
									user_id: bot,
									bot_id: "B123ABC456",
									team: "Fixture",
									user: "bot",
								}
							: form.get("text") === "Reply to refuse this"
								? { ok: false, error: "channel_not_found" }
								: { ok: true, ts: "1355517600.000005" }
				response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(receipt))
			})
		})
		await new Promise<void>((ready) => {
			vendor.listen(0, "127.0.0.1", ready)
		})
		const address = vendor.address()
		if (address === null || typeof address === "string") {
			throw new Error("Slack fixture did not bind a port.")
		}
		const release = Promise.withResolvers<string | null>()
		const provider = await startFakeOpenAIResponsesServer((request) =>
			request.lastUserText === "wait before reply"
				? { kind: "hold", release: release.promise }
				: request.lastUserText === "long reply"
					? { kind: "reply", text: longReply }
					: { kind: "reply", text: `Reply to ${request.lastUserText}` },
		)
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: "https://slack.com",
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/CatalogPollingFixture.stack.ts",
					stack: "CatalogPollingFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Slack fixture agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Slack fixture environment" }),
				api.createResource("/v1/vaults", { display_name: "Slack fixture vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token,
					scope: { match: "prefix", targets: ["https://slack.com/api/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const input = {
				type: "slack",
				team_id: team,
				application_id: application,
				agent_id: agent.id,
				environment_id: environment.id,
				signing_secret: secret,
				credential: { vault_id: vault.id, credential_id: credential.id },
			}
			expect(
				(
					await api.apiJson("/v1/inbound_channels", {
						method: "POST",
						body: { ...input, team_id: "TFOREIGN" },
						signal,
					})
				).status,
			).toBe(400)
			expect(
				(
					await api.apiJson("/v1/inbound_channels", {
						method: "POST",
						body: { ...input, space },
						signal,
					})
				).status,
			).toBe(400)
			// The credential check reads the team, so only the app ID is carried by hand.
			const { team_id: _, ...unteamed } = input
			const created = await api.apiJson<{
				readonly id: string
				readonly path: string
				readonly setup?: {
					readonly steps: ReadonlyArray<string>
					readonly values: Readonly<Record<string, string>>
				}
			}>("/v1/inbound_channels", {
				method: "POST",
				body: unteamed,
				signal,
			})
			expect(created.status, JSON.stringify(created.body)).toBe(201)
			expect(created.body).toMatchObject({
				team_id: team,
				bot_user_id: bot,
				application_id: application,
				receiver_url: new URL(created.body.path, baseUrl).href,
				registration: { status: "manual" },
			})
			expect(created.body.setup?.values).toEqual({
				receiver_url: new URL(created.body.path, baseUrl).href,
			})
			expect(created.body.setup?.steps).toContain(
				`Enter this address as the Request URL: ${new URL(created.body.path, baseUrl).href}`,
			)
			expect(created.body).not.toHaveProperty("space")
			expect(JSON.stringify(created.body)).not.toContain(secret)
			expect(created.body).toMatchObject({
				credential: { vault_id: vault.id, credential_id: credential.id },
			})
			expect(JSON.stringify(created.body)).not.toContain(token)
			const bindings = await api.apiJson<{
				readonly data: ReadonlyArray<{ readonly id: string }>
				readonly next_page: string | null
			}>("/v1/inbound_channels", { signal })
			expect(bindings.status).toBe(200)
			expect(created.body).not.toHaveProperty("has_session_inputs")
			const listed = { ...created.body, has_session_inputs: false }
			expect(bindings.body).toEqual({ data: [listed], next_page: null })
			const retrieved = await api.apiJson(`/v1/inbound_channels/${created.body.id}`, { signal })
			expect(retrieved.status).toBe(200)
			expect(retrieved.body).toEqual(listed)
			expect(JSON.stringify(bindings.body)).not.toContain(secret)
			expect(JSON.stringify(bindings.body)).not.toContain(token)
			const post = (payload: JsonObject, tampered = false, path = created.body.path) => {
				const body = JSON.stringify(payload)
				return fetch(baseUrl + path, {
					method: "POST",
					headers: sign(body),
					body: tampered ? body + " " : body,
					signal,
				})
			}
			const challenge = { type: "url_verification", challenge: "local-fixture-challenge" }
			expect((await post(challenge, true)).status).toBe(401)
			const challenged = await post(challenge)
			expect(challenged.status).toBe(200)
			expect(challenged.headers.get("content-type")).toContain("text/plain")
			expect(await challenged.text()).toBe(challenge.challenge)

			const first = message("EvFixtureFirst", "first signed DM", root)
			const second = message("EvFixtureSecond", "second signed DM", "1355517524.000005", root)
			for (const foreign of [
				{ ...first, api_app_id: "AOTHER" },
				{ ...first, authorizations: [{ ...first.authorizations[0], user_id: "UOTHER" }] },
				{ ...first, is_ext_shared_channel: true },
			]) {
				expect(await (await post(foreign)).json()).toEqual({ status: "ignored" })
			}
			const admissions = await Promise.all([post(first), post(second), post(first)])
			expect(await Promise.all(admissions.map((answer) => answer.json()))).toEqual([
				{ status: "accepted" },
				{ status: "accepted" },
				{ status: "accepted" },
			])
			const list = () =>
				api.apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>("/v1/sessions", {
					signal,
				})
			// One message reaches the session while the other is being answered. Sent before the model is
			// called, it joins that turn and one reply answers both; sent after, it gets a turn and a reply of its own.
			await expect
				.poll(() => provider.requests.at(-1)?.userTexts.toSorted(), { timeout: 45_000 })
				.toEqual(["first signed DM", "second signed DM"])
			const turns = provider.requests.length
			expect([1, 2]).toContain(turns)
			await expect
				.poll(() => calls.filter((call) => call.path === "/api/chat.postMessage").length, {
					timeout: 45_000,
				})
				.toBe(turns)
			expect((await list()).body.data).toHaveLength(1)
			const replies = calls.filter((call) => call.path === "/api/chat.postMessage")
			expect(replies.map((call) => call.thread)).toEqual(replies.map(() => root))
			expect(replies.map((call) => call.text)).toEqual(
				provider.requests.map((request) => `Reply to ${request.lastUserText}`),
			)
			expect(replies.map((call) => call.channel)).toEqual(replies.map(() => space))
			expect(calls.every((call) => call.credential === `Bearer ${token}`)).toBe(true)

			const guarded = await api.createResource<{ id: string; path: string }>(
				"/v1/inbound_channels",
				{ ...input, senders: { type: "listed", ids: [person.user] } },
			)
			const unlisted = message("EvFixtureUnlisted", "unlisted DM", root, undefined, stranger)
			expect(await (await post(unlisted, false, guarded.path)).json()).toEqual({
				status: "ignored",
			})
			const [firstSession] = (await list()).body.data
			expect(
				await (
					await post(message("EvFixtureStranger", "second person DM", root, undefined, stranger))
				).json(),
			).toEqual({ status: "accepted" })
			await expect
				.poll(() => calls.filter((call) => call.path === "/api/chat.postMessage").length, {
					timeout: 45_000,
				})
				.toBe(turns + 1)
			expect(calls.at(-1)).toMatchObject({
				channel: stranger.channel,
				thread: root,
				text: "Reply to second person DM",
			})
			expect(provider.requests.at(-1)?.userTexts).toEqual(["second person DM"])
			const sessions = (await list()).body.data
			expect(sessions).toHaveLength(2)
			expect(sessions.filter(({ id }) => id !== firstSession?.id)).toHaveLength(1)
			expect(
				await (await post(message("EvFixtureOther", "different root", "1355517525.000005"))).json(),
			).toEqual({ status: "accepted" })
			await expect
				.poll(() => calls.filter((call) => call.path === "/api/chat.postMessage").length, {
					timeout: 45_000,
				})
				.toBe(turns + 2)
			expect(calls.at(-1)).toMatchObject({ channel: space, text: "Reply to different root" })
			expect((await list()).body.data).toHaveLength(3)

			const followUp = async (id: string, text: string, ts: string) => {
				expect(await (await post(message(id, text, ts, "1355517525.000005"))).json()).toEqual({
					status: "accepted",
				})
			}
			const repliesAfter = (start: number) =>
				calls
					.slice(start)
					.flatMap((call) => (call.path === "/api/chat.postMessage" ? [call.text] : []))
			let before = calls.length
			await followUp("EvFixtureLong", "long reply", "1355517527.000005")
			await expect
				.poll(() => repliesAfter(before), { timeout: 45_000 })
				.toEqual([`${"a".repeat(3000)}\n\n`, "b".repeat(3000)])
			expect(calls.slice(before).every((call) => call.thread === "1355517525.000005")).toBe(true)

			before = calls.length
			await followUp("EvFixtureThrottled", "throttle once", "1355517527.500005")
			await expect
				.poll(() => repliesAfter(before), { timeout: 45_000 })
				.toEqual(["Reply to throttle once"])
			expect(throttled).toBe(1)

			const hook = await api.createResource<{ readonly id: string }>("/v1/webhooks", {
				url: "https://127.0.0.1.nip.io/channel-failures",
				event_types: ["inbound_channel.delivery_failed"],
			})
			before = calls.length
			await followUp("EvFixtureRefused", "refuse this", "1355517528.000005")
			await expect
				.poll(
					async () =>
						(
							await api.apiJson<{
								readonly data: ReadonlyArray<{ readonly event_type: string }>
							}>(`/v1/webhooks/${hook.id}/deliveries?limit=50`, { signal })
						).body.data.map((delivery) => delivery.event_type),
					{ timeout: 45_000 },
				)
				.toEqual(["inbound_channel.delivery_failed"])
			expect(repliesAfter(before)).toEqual(["Reply to refuse this"])
			expect(throttled).toBe(1)
			expect(
				(await api.apiJson(`/v1/webhooks/${hook.id}`, { method: "DELETE", signal })).status,
			).toBe(200)

			expect(
				await (
					await post(
						message(
							"EvFixturePending",
							"wait before reply",
							"1355517526.000005",
							"1355517525.000005",
						),
					)
				).json(),
			).toEqual({ status: "accepted" })
			await provider.waitForRequest(
				(request) => request.lastUserText === "wait before reply",
				45_000,
			)
			const credentialPath = `/v1/vaults/${vault.id}/credentials/${credential.id}`
			const refused = await api.apiJson(credentialPath, { method: "DELETE", signal })
			expect(refused.status).toBe(409)
			expect(
				[created.body.id, guarded.id].filter((id) => JSON.stringify(refused.body).includes(id)),
			).toHaveLength(1)
			before = calls.length
			release.resolve("Reply after the refused removal")
			await expect
				.poll(() => repliesAfter(before), { timeout: 45_000 })
				.toEqual(["Reply after the refused removal"])
			expect((await list()).body.data).toHaveLength(3)
			expect(
				(await api.apiJson(`/v1/inbound_channels/${created.body.id}`, { method: "DELETE", signal }))
					.status,
			).toBe(200)
			expect(
				(
					await api.apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
						"/v1/inbound_channels",
						{ signal },
					)
				).body.data.map(({ id }) => id),
			).toEqual([guarded.id])
			expect((await post(first)).status).toBe(404)
			const stillGuarded = await api.apiJson(credentialPath, { method: "DELETE", signal })
			expect(stillGuarded.status).toBe(409)
			expect(JSON.stringify(stillGuarded.body)).toContain(guarded.id)
		} finally {
			release.resolve(null)
			await worker?.stop()
			await provider.close()
			await new Promise<void>((closed) => {
				vendor.close(() => closed())
			})
		}
	},
)

/** Every scope a channel's rules name, wherever the rule sits. */
const scopesIn = (value: unknown): ReadonlyArray<string> =>
	Array.isArray(value)
		? value.flatMap(scopesIn)
		: typeof value === "object" && value !== null
			? Object.entries(value).flatMap(([key, field]) =>
					key === "scopes" && Array.isArray(field)
						? field.filter((scope): scope is string => typeof scope === "string")
						: scopesIn(field),
				)
			: []

it(
	"answers a Slack channel with an app manifest pointing at its receiver URL, and a catalog entry with what create takes",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 120_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const vendor = createServer((request, response) => {
			const url =
				typeof request.headers["x-fixture-provider-url"] === "string"
					? new URL(request.headers["x-fixture-provider-url"])
					: null
			// https://docs.slack.dev/reference/methods/auth.test
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(
					JSON.stringify(
						url?.origin === "https://slack.com" &&
							url.pathname === "/api/auth.test" &&
							request.headers.authorization === `Bearer ${token}`
							? { ok: true, team_id: team, user_id: bot, bot_id: "B123ABC456", team: "Fixture" }
							: { ok: false, error: "invalid_auth" },
					),
				)
		})
		await new Promise<void>((ready) => {
			vendor.listen(0, "127.0.0.1", ready)
		})
		const address = vendor.address()
		if (address === null || typeof address === "string") {
			throw new Error("Slack fixture did not bind a port.")
		}
		const provider = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: "unused" }))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: "https://slack.com",
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/InboundRegistrationFixture.stack.ts",
					stack: "InboundRegistrationFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const entries = Object.fromEntries(
				await Promise.all(
					["telegram", "slack", "discord", "line"].map(
						async (id) =>
							[
								id,
								(await api.apiJson<{ readonly channel?: unknown }>(`/v1/catalog_entries/${id}`))
									.body.channel,
							] as const,
					),
				),
			)
			expect(entries).toMatchObject({
				telegram: { inputs: [], credential: "bot_token", registration: "automatic" },
				slack: {
					inputs: ["application_id", "signing_secret"],
					credential: "bot_token",
					registration: "manual",
					manifest: true,
					create_without_credential: true,
					actions: true,
					typing: true,
				},
				discord: { inputs: [], credential: "bot_token", registration: "automatic", typing: false },
				line: {
					inputs: ["signing_secret"],
					credential: "channel_access_token",
					registration: "automatic",
				},
			})
			expect((entries["slack"] as { readonly steps: ReadonlyArray<string> }).steps).toContain(
				"Enter this address as the Request URL: {events_url}",
			)

			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", {
					name: "Support desk agent for the whole Fixture workspace",
					model: TEST_MODEL,
				}),
				api.createResource("/v1/environments", { name: "Slack manifest environment" }),
				api.createResource("/v1/vaults", { display_name: "Slack manifest vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token,
					scope: { match: "prefix", targets: ["https://slack.com/api/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const created = await api.createResource<{
				readonly id: string
				readonly receiver_url: string
				readonly setup: {
					readonly manifest?: {
						readonly format: string
						readonly body: string
						readonly create_url?: string
					}
				}
			}>("/v1/inbound_channels", {
				type: "slack",
				application_id: application,
				agent_id: agent.id,
				environment_id: environment.id,
				signing_secret: secret,
				credential: { vault_id: vault.id, credential_id: credential.id },
			})
			expect(created.receiver_url).toMatch(/^https:\/\/inbound-registration\.example\.com\/v1\//u)
			const manifest = created.setup.manifest
			if (manifest === undefined) {
				throw new Error("The Slack channel was answered without an app manifest.")
			}
			expect(manifest.format).toBe("json")
			const body = JSON.parse(manifest.body) as {
				readonly display_information: { readonly name: string }
				readonly oauth_config: { readonly scopes: { readonly bot: ReadonlyArray<string> } }
				readonly settings: {
					readonly event_subscriptions: { readonly request_url: string }
					readonly interactivity: { readonly request_url: string }
				}
			}
			// The agent's name, cut to the 35 characters an app name may have.
			expect(body.display_information.name).toBe("Support desk agent for the whole Fi")
			expect(body.settings.event_subscriptions.request_url).toBe(created.receiver_url)
			expect(body.settings.interactivity.request_url).toBe(created.receiver_url)
			const { channels } = await import("@checkfu/integrations/channels")
			const needed = new Set(scopesIn(channels.slack.surface))
			expect(needed.has("chat:write")).toBe(true)
			expect(body.oauth_config.scopes.bot).toEqual(expect.arrayContaining([...needed]))
			expect(manifest.create_url).toBe(
				`https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(manifest.body)}`,
			)
			expect(
				(await api.apiJson<{ readonly setup?: unknown }>(`/v1/inbound_channels/${created.id}`)).body
					.setup,
			).toEqual(created.setup)
		} finally {
			await worker?.stop()
			await provider.close()
			await new Promise<void>((closed) => {
				vendor.close(() => closed())
			})
		}
	},
)

it(
	"creates a Slack channel before its app, answers Slack's URL check, and finishes it with the app's token and secret",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const posted: Array<{ readonly channel: string | null; readonly text: string | null }> = []
		const vendor = createServer((request, response) => {
			const url =
				typeof request.headers["x-fixture-provider-url"] === "string"
					? new URL(request.headers["x-fixture-provider-url"])
					: null
			request.setEncoding("utf8")
			let body = ""
			request.on("data", (chunk: string) => {
				body += chunk
			})
			request.on("end", () => {
				const authorized =
					url?.origin === "https://slack.com" && request.headers.authorization === `Bearer ${token}`
				if (authorized && url.pathname === "/api/chat.postMessage") {
					const form = new URLSearchParams(body)
					posted.push({ channel: form.get("channel"), text: form.get("text") })
				}
				response
					.writeHead(200, { "content-type": "application/json" })
					.end(
						JSON.stringify(
							!authorized
								? { ok: false, error: "invalid_auth" }
								: url.pathname === "/api/auth.test"
									? { ok: true, team_id: team, user_id: bot, bot_id: "B123ABC456", team: "Fixture" }
									: { ok: true, ts: "1355517600.000005" },
						),
					)
			})
		})
		await new Promise<void>((ready) => {
			vendor.listen(0, "127.0.0.1", ready)
		})
		const address = vendor.address()
		if (address === null || typeof address === "string") {
			throw new Error("Slack fixture did not bind a port.")
		}
		const provider = await startFakeOpenAIResponsesServer((request) => ({
			kind: "reply",
			text: `Reply to ${request.lastUserText}`,
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: "https://slack.com",
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/InboundRegistrationFixture.stack.ts",
					stack: "InboundRegistrationFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Pending Slack agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Pending Slack environment" }),
				api.createResource("/v1/vaults", { display_name: "Pending Slack vault" }),
			])
			const target = { type: "slack", agent_id: agent.id, environment_id: environment.id }
			interface Channel {
				readonly id: string
				readonly path: string
				readonly receiver_url: string
				readonly registration: { readonly status: string; readonly detail?: string }
				readonly setup: {
					readonly steps: ReadonlyArray<string>
					readonly manifest?: { readonly body: string; readonly create_url?: string }
				}
			}
			const pending = await api.createResource<Channel>("/v1/inbound_channels", target)
			expect(pending.registration.status).toBe("pending")
			expect(pending).not.toHaveProperty("bot_user_id")
			expect(pending.receiver_url).toMatch(/^https:\/\/inbound-registration\.example\.com\/v1\//u)
			const manifest = pending.setup.manifest
			if (manifest === undefined) {
				throw new Error("The pending Slack channel was answered without an app manifest.")
			}
			const settings = (
				JSON.parse(manifest.body) as {
					readonly settings: {
						readonly event_subscriptions: { readonly request_url: string }
						readonly interactivity: { readonly request_url: string }
					}
				}
			).settings
			expect(settings.event_subscriptions.request_url).toBe(pending.receiver_url)
			expect(settings.interactivity.request_url).toBe(pending.receiver_url)
			expect(manifest.create_url).toContain("manifest_json=")
			expect(pending.setup.steps).toHaveLength(3)

			// Slack checks the request URL while it makes the app, before anyone holds its signing secret.
			const receiver = baseUrl + pending.path
			const checked = await fetch(receiver, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					token: "Jhj5dZrVaK7ZwHHjRyZWjbDl",
					challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P",
					type: "url_verification",
				}),
				signal,
			})
			expect(checked.status).toBe(200)
			expect(await checked.text()).toBe("3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P")
			const deliver = (payload: JsonObject) => {
				const body = JSON.stringify(payload)
				return fetch(receiver, { method: "POST", headers: sign(body), body, signal })
			}
			const early = message("EvPendingEarly", "too early", root)
			expect((await deliver(early)).status).toBe(409)
			const sessions = () =>
				api.apiJson<{ readonly data: ReadonlyArray<unknown> }>("/v1/sessions", { signal })
			expect((await sessions()).body.data).toEqual([])

			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token,
					scope: { match: "prefix", targets: ["https://slack.com/api/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const finished = await api.apiJson<Channel>(`/v1/inbound_channels/${pending.id}`, {
				method: "POST",
				body: {
					credential: { vault_id: vault.id, credential_id: credential.id },
					signing_secret: secret,
				},
				signal,
			})
			expect(finished.status, JSON.stringify(finished.body)).toBe(200)
			expect(finished.body).toMatchObject({
				id: pending.id,
				team_id: team,
				bot_user_id: bot,
				registration: { status: "manual" },
			})
			expect(finished.body).not.toHaveProperty("application_id")

			// Left unfinished, a second channel is deleted when its window closes.
			const abandoned = await api.createResource<Channel>("/v1/inbound_channels", target)

			const hello = message("EvPendingHello", "hello after finish", "1355517530.000005")
			expect(await (await deliver(hello)).json()).toEqual({ status: "accepted" })
			await expect
				.poll(() => posted.map(({ text }) => text), { timeout: 60_000 })
				.toEqual(["Reply to hello after finish"])
			expect(posted[0]?.channel).toBe(space)
			const bound = await api.apiJson(`/v1/inbound_channels/${pending.id}`, { signal })
			expect(bound.body).toMatchObject({ application_id: application })
			const foreign = { ...message("EvPendingForeign", "other app", "1355517531.000005") }
			expect(await (await deliver({ ...foreign, api_app_id: "AOTHER" })).json()).toEqual({
				status: "ignored",
			})

			await expect
				.poll(
					async () =>
						(await api.apiJson(`/v1/inbound_channels/${abandoned.id}`, { signal })).status,
					{ timeout: 90_000, interval: 2000 },
				)
				.toBe(404)
			const listed = await api.apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				"/v1/inbound_channels",
				{ signal },
			)
			expect(listed.body.data.map(({ id }) => id)).toEqual([pending.id])
		} finally {
			await worker?.stop()
			await provider.close()
			await new Promise<void>((closed) => {
				vendor.close(() => closed())
			})
		}
	},
)
