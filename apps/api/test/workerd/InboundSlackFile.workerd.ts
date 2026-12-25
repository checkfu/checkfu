import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { once } from "node:events"
import { createServer, serve } from "@emulators/core"
import { getSlackStore, seedFromConfig, slackPlugin } from "@emulators/slack"
import type { JsonObject } from "effect/Schema"
import { expect, it } from "vitest"
import { MAX_CHANNEL_IMAGE_BYTES } from "../../src/Connection/VaultChannelFile.ts"
import { mcpSamplePng } from "./FakeMcpServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const secret = "local-slack-image-signing-secret"
const token = "xoxb-local-image-fixture"
const sender = "xoxp-local-image-sender"
const application = "A123IMAGES"
const bot = "U123IMAGES"
const botId = "B123IMAGES"
const filesOrigin = "https://files.slack.com"
const apiOrigin = "https://slack.com"
const png = Uint8Array.from(Buffer.from(mcpSamplePng, "base64"))
const filePng = { "content-type": "image/png" }
const pdf = new TextEncoder().encode(`%PDF-1.4\n${"report line\n".repeat(170)}%%EOF\n`)

const sign = (body: string) => {
	const time = String(Math.floor(Date.now() / 1000))
	return {
		"content-type": "application/json",
		"x-slack-request-timestamp": time,
		"x-slack-signature": `v0=${createHmac("sha256", secret).update(`v0:${time}:`).update(body).digest("hex")}`,
	}
}

async function startSlackImageEmulator() {
	const emulator = createServer(slackPlugin, { baseUrl: filesOrigin })
	seedFromConfig(emulator.store, emulator.baseUrl, {
		users: [{ name: "image-sender" }],
		oauth_apps: [
			{
				app_id: application,
				name: "Image fixture",
				client_id: "slack-image-client",
				client_secret: "slack-image-local-client-secret",
				redirect_uris: ["http://localhost/slack/callback"],
				bot_id: botId,
				bot_user_id: bot,
				scopes: ["files:read", "chat:write"],
			},
		],
		tokens: [
			{
				token,
				type: "bot",
				user_id: bot,
				bot_id: botId,
				app_id: application,
				scopes: ["files:read", "chat:write"],
			},
			{
				token: sender,
				type: "user",
				user: "image-sender",
				scopes: ["im:write", "chat:write", "files:write"],
			},
		],
		signing_secret: secret,
		strict_scopes: true,
	})
	const call = async <A>(path: string, payload: JsonObject, credential = sender) => {
		const response = await emulator.app.fetch(
			new Request(apiOrigin + path, {
				method: "POST",
				headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
				body: JSON.stringify(payload),
			}),
		)
		const result = (await response.json()) as A & { readonly ok: boolean }
		expect(result.ok, JSON.stringify(result)).toBe(true)
		return result
	}
	const identity = await call<{ team_id: string; user_id: string; bot_id: string }>(
		"/api/auth.test",
		{},
		token,
	)
	expect(identity).toMatchObject({ user_id: bot, bot_id: botId })
	const { channel } = await call<{ channel: { id: string } }>("/api/conversations.open", {
		users: bot,
	})
	const uploads = async (filename: string, share: boolean) => {
		const { upload_url, file_id } = await call<{ upload_url: string; file_id: string }>(
			"/api/files.getUploadURLExternal",
			{ filename, length: png.byteLength },
		)
		const uploaded = await emulator.app.fetch(
			new Request(filesOrigin + new URL(upload_url).pathname, {
				method: "POST",
				headers: { "content-type": "application/octet-stream" },
				body: png,
			}),
		)
		expect(uploaded.status, await uploaded.text()).toBe(200)
		const {
			files: [file],
		} = await call<{ files: ReadonlyArray<JsonObject> }>("/api/files.completeUploadExternal", {
			files: [{ id: file_id }],
			...(share ? { channel_id: channel.id } : {}),
		})
		assert.ok(file !== undefined && typeof file.url_private === "string")
		// The emulator's optional private-download link adds a local query. Exercise the documented private file path.
		return Object.assign({}, file, { url_private_download: file.url_private })
	}
	const requests: Array<{
		readonly path: string
		readonly status: number
		readonly credential: string | null
	}> = []
	let followed = false
	const gateway = serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			if (new URL(request.url).pathname === "/redirect-target") {
				followed = true
				return new Response(png, { headers: filePng })
			}
			const url = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
			if (url === null || (url.origin !== filesOrigin && url.origin !== apiOrigin)) {
				return new Response(null, { status: 403 })
			}
			let response: Response
			switch (url.pathname) {
				case "/files-pri/FREDIRECT/image.png":
					response = Response.redirect(new URL("/redirect-target", request.url), 302)
					break
				case "/files-pri/FREPORT/report.pdf":
					response = new Response(pdf, { headers: { "content-type": "application/pdf" } })
					break
				case "/files-pri/FOVERSIZE/image.png":
					response = new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(png)
								controller.enqueue(new Uint8Array(MAX_CHANNEL_IMAGE_BYTES + 1))
								controller.close()
							},
						}),
						{ headers: filePng },
					)
					break
				default:
					response = await emulator.app.fetch(new Request(url, request))
			}
			requests.push({
				path: url.pathname,
				status: response.status,
				credential: request.headers.get("authorization"),
			})
			return response
		},
	})
	if (!gateway.listening) {
		await once(gateway, "listening")
	}
	const address = gateway.address()
	assert.ok(address !== null && typeof address !== "string")
	return {
		url: `http://127.0.0.1:${address.port}`,
		team: identity.team_id,
		space: channel.id,
		requests,
		replies: (root: string) =>
			getSlackStore(emulator.store)
				.messages.all()
				.filter(
					(message) =>
						message.channel_id === channel.id && message.thread_ts === root && message.user === bot,
				),
		followedRedirect: () => followed,
		uploads,
		subscribe: (url: string) =>
			emulator.webhooks.register({ url, owner: "slack", events: ["message"], active: true }),
		deliveries: (subscription: number) => emulator.webhooks.getDeliveries(subscription),
		post: (text: string) =>
			call<{ ts: string }>("/api/chat.postMessage", { channel: channel.id, text }),
		close: () =>
			new Promise<void>((closed) => {
				gateway.close(() => closed())
				gateway.closeAllConnections()
			}),
	}
}

it(
	"delivers a scoped Slack file as a native Session image and names each one it could not download, but skips an upload Slack marks file_share",
	{
		timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000,
		tags: ["acceptance"],
	},
	async ({ signal }) => {
		const slack = await startSlackImageEmulator()
		const provider = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Slack fixture reply",
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			const image = await slack.uploads("image.png", true)
			const denied = await slack.uploads("private.png", false)
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: slack.url,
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
				api.createResource("/v1/agents", { name: "Slack image agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Slack image environment" }),
				api.createResource("/v1/vaults", { display_name: "Slack image vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token,
					scope: { match: "prefix", targets: [`${apiOrigin}/api/`, `${filesOrigin}/files-pri/`] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const binding = await api.createResource<{ id: string; path: string }>(
				"/v1/inbound_channels",
				{
					type: "slack",
					team_id: slack.team,
					application_id: application,
					agent_id: agent.id,
					environment_id: environment.id,
					signing_secret: secret,
					credential: { vault_id: vault.id, credential_id: credential.id },
				},
			)
			const subscription = slack.subscribe(baseUrl + binding.path)
			const root = await slack.post("Native signed DM")
			await provider.waitForRequest(
				(request) => request.lastUserText === "Native signed DM",
				45_000,
			)
			const native = slack
				.deliveries(subscription.id)
				.find((delivery) => delivery.status_code === 200)?.payload
			expect(native).toMatchObject({
				api_app_id: application,
				team_id: slack.team,
				is_ext_shared_channel: false,
				authorizations: [
					{ team_id: slack.team, user_id: bot, is_bot: true, is_enterprise_install: false },
				],
				event: { channel: slack.space, channel_type: "im", ts: root.ts, text: "Native signed DM" },
			})
			assert.ok(native !== null && typeof native === "object" && "event" in native)
			const envelope = native as JsonObject & { event: JsonObject }
			const deliver = async (
				id: string,
				file: JsonObject,
				text: string,
				parent?: string,
				subtype?: string,
			) => {
				const body = JSON.stringify(
					Object.assign({}, envelope, {
						event_id: id,
						event: Object.assign({}, envelope.event, {
							ts: `1750000000.${id.slice(-6)}`,
							text,
							files: [file],
							...(parent === undefined ? {} : { thread_ts: parent }),
							...(subtype === undefined ? {} : { subtype }),
						}),
					}),
				)
				const response = await fetch(baseUrl + binding.path, {
					method: "POST",
					body,
					headers: sign(body),
					signal,
				})
				expect(response.status).toBe(200)
				expect(await response.json()).toEqual({
					status: subtype === undefined ? "accepted" : "ignored",
				})
			}
			// The emulator emits file_share for uploads. Its accepted ordinary DM envelope drives the image-only fixture.
			await deliver("Ev000001", image, "", root.ts)
			await deliver("Ev000001", image, "", root.ts)
			const imageRequest = await provider.waitForRequest(
				(request) => JSON.stringify(request.body).includes(`data:image/png;base64,${mcpSamplePng}`),
				45_000,
			)
			expect(imageRequest.lastUserText).toBe("Image attachment")
			expect(JSON.stringify(imageRequest.body)).not.toContain(filesOrigin)
			expect(JSON.stringify(imageRequest.body)).not.toContain(token)
			const { data } = (
				await api.apiJson<{ data: Array<{ id: string }> }>("/v1/sessions", { signal })
			).body
			expect(data).toHaveLength(1)
			const session = data[0]
			assert.ok(session)
			const imageEvent = (await api.listAllEvents(session.id)).find(
				(event) =>
					event.type === "user.message" &&
					JSON.stringify(event).includes('"media_type":"image/png"'),
			)
			expect(imageEvent).toBeDefined()
			expect(JSON.stringify(imageEvent)).not.toContain(filesOrigin)
			await expect.poll(() => slack.replies(root.ts).length, { timeout: 45_000 }).toBe(2)

			const synthetic = (id: string) =>
				Object.assign({}, image, {
					id,
					url_private_download: `${filesOrigin}/files-pri/${id}/image.png`,
				})
			for (const [id, file, caption, name] of [
				["Ev000002", denied, "Denied image", "private.png"],
				["Ev000003", synthetic("FREDIRECT"), "Redirected image", "image.png"],
				["Ev000004", synthetic("FOVERSIZE"), "Oversize image", "image.png"],
			] as const) {
				await deliver(id, file, caption)
				const response = await provider.waitForRequest(
					(request) => request.lastUserText.startsWith(caption),
					45_000,
				)
				expect(response.lastUserText).toBe(
					`${caption}\n[Attachment not delivered: ${name}, image/png, ${png.byteLength} B. It could not be read from the channel.]`,
				)
				expect(JSON.stringify(response.body)).not.toContain("input_image")
			}
			await deliver("Ev000006", image, "Uploaded image", undefined, "file_share")
			await deliver(
				"Ev000005",
				Object.assign({}, image, {
					id: "FREPORT",
					name: "report.pdf",
					title: "report.pdf",
					mimetype: "application/pdf",
					filetype: "pdf",
					size: pdf.byteLength,
					url_private_download: `${filesOrigin}/files-pri/FREPORT/report.pdf`,
				}),
				"Here is the report",
				root.ts,
			)
			const report = await provider.waitForRequest(
				(request) => request.lastUserText.startsWith("Here is the report"),
				45_000,
			)
			expect(report.lastUserText).toBe(
				"Here is the report\n[Attachment: /mnt/session/uploads/report.pdf, application/pdf, 2 KB]",
			)
			expect(
				provider.requests.some(({ lastUserText }) => lastUserText.startsWith("Uploaded image")),
			).toBe(false)
			const { resources } = (
				await api.apiJson<{
					resources: Array<{ type: string; file_id?: string; mount_path: string }>
				}>(`/v1/sessions/${session.id}`, { signal })
			).body
			const mount = resources.find(({ type }) => type === "file")
			expect(mount?.mount_path).toBe("/mnt/session/uploads/report.pdf")
			assert.ok(mount?.file_id !== undefined)
			expect(new Uint8Array(await api.fileBytes(mount.file_id))).toEqual(pdf)
			const fileGets = slack.requests.filter(({ path }) => path.startsWith("/files-pri/"))
			expect(fileGets.map(({ status }) => status)).toEqual([200, 404, 302, 200, 200])
			expect(fileGets.every(({ credential: value }) => value === `Bearer ${token}`)).toBe(true)
			expect(slack.followedRedirect()).toBe(false)
		} finally {
			await worker?.stop()
			await provider.close()
			await slack.close()
		}
	},
)
