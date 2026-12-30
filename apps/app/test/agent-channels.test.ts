// @vitest-environment happy-dom
import type { JsonAgent } from "@checkfu/sdk/client"
import { fireEvent, waitFor, within } from "@testing-library/dom"
import { BrowserHost } from "effect/ui/html"
import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { channelForm, orderChannels, refusalField } from "../src/channel-setup.ts"
import type { ChannelEntry } from "../src/channel-setup.ts"
import { findOrCreateChannelVault } from "../src/channel-vault.ts"
import { AddChannel } from "../src/pages/AddChannel.ts"
import { AgentChannels } from "../src/pages/AgentChannels.ts"
import { ChannelDetail } from "../src/pages/ChannelDetail.ts"
import {
	button,
	click,
	mountRoute,
	mountView,
	press,
	settle,
	stubApi,
	submit,
	type,
} from "./native-dom.ts"
import type { Request } from "./native-dom.ts"

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

const wait = { timeout: 5000 }
const at = "2026-12-14T00:00:00.000Z"
const deletedToken = (id: string) => ({
	status: 200,
	body: { id, type: "vault_credential_deleted" },
})
const agent = "agt_channel"
const channelId = "inc_" + "a".repeat(24)
const receiver = `https://api.test/v1/incoming/${channelId}`

const telegram = {
	id: "telegram",
	name: "Telegram",
	api: { settings: [], credentials: [] },
	channel: {
		inputs: [],
		credential: "bot_token",
		registration: "automatic",
		manifest: false,
		create_without_credential: false,
		actions: true,
		typing: true,
		pairing_codes: true,
		steps: ["Call setWebhook with url set to {events_url}"],
	},
} as const
const slack = {
	id: "slack",
	name: "Slack",
	api: {
		settings: [],
		credentials: [
			{ id: "token", label: "Bot or user token", checkable: true },
			{ id: "bot_token", label: "Slack bot token", checkable: true },
		],
	},
	channel: {
		inputs: ["application_id", "signing_secret"],
		credential: "bot_token",
		registration: "manual",
		manifest: true,
		create_without_credential: true,
		actions: true,
		typing: true,
		pairing_codes: true,
		steps: ["On Basic Information, copy the Signing Secret.", "Request URL: {events_url}"],
	},
} as const
const whatsapp = {
	id: "whatsapp",
	name: "WhatsApp",
	api: {
		settings: [{ id: "phone_number_id", label: "Phone number ID", placeholder: "106540352242922" }],
		credentials: [{ id: "access_token", label: "System user access token", checkable: true }],
	},
	channel: {
		inputs: ["identity_id", "signing_secret", "verification_token"],
		credential: "access_token",
		registration: "manual",
		manifest: false,
		create_without_credential: false,
		actions: true,
		typing: true,
		pairing_codes: true,
		steps: [],
	},
} as const
const viber = { id: "viber", name: "Viber", api: { settings: [], credentials: [] } }
const twilio = { id: "twilio", name: "Twilio", api: { settings: [], credentials: [] } }
const entryOf = (id: string) =>
	[telegram, slack, whatsapp, viber, twilio].find((entry) => entry.id === id)

const environment = (id: string, name: string) => ({
	id,
	type: "environment",
	name,
	version: 1,
	description: null,
	metadata: {},
	runner_key: null,
	config: { type: "cloud", networking: { type: "unrestricted" } },
	created_at: at,
	updated_at: at,
	archived_at: null,
})
const vault = (id: string, display_name: string) => ({
	id,
	type: "vault",
	display_name,
	metadata: {},
	created_at: at,
	updated_at: at,
	archived_at: null,
})
const created = (type: string) => ({
	id: channelId,
	type,
	agent_id: agent,
	environment_id: "env_newest",
	agent_updates: "follow",
	bot_user_id: "bot",
	path: `/v1/incoming/${channelId}`,
	receiver_url: receiver,
})

const pathOf = (request: Request) => request.path.split("?")[0] ?? request.path
const posts = (sent: ReadonlyArray<Request>, path: string) =>
	sent.filter((request) => request.method === "POST" && pathOf(request) === path)

const mountAdd = (props: Parameters<typeof AddChannel>[1]["props"]) =>
	mountView("/agents/agt_channel?view=channels&channel=new", (container) =>
		BrowserHost.mountEffect(AddChannel, Effect.succeed(props), container),
	)

describe("channel form", () => {
	it("asks for exactly the inputs a channel's catalog entry says create still needs", () => {
		const fields = (entry: ChannelEntry) => {
			const form = channelForm(entry)
			return form._tag === "Form"
				? [form.tokenLabel, ...form.fields.map(({ label }) => label)]
				: form
		}
		expect(fields(telegram)).toEqual(["Telegram bot token"])
		expect(fields(slack)).toEqual(["Slack bot token", "Slack app ID", "Slack signing secret"])
		expect(fields(whatsapp)).toEqual([
			"System user access token",
			"WhatsApp account ID",
			"WhatsApp signing secret",
			"Verification token",
			"Phone number ID",
		])
		expect(channelForm(viber)).toMatchObject({ _tag: "Missing" })
		expect(
			channelForm({
				...slack,
				channel: { ...slack.channel, inputs: ["space", "settings"] },
			}),
		).toMatchObject({ _tag: "Missing", reason: expect.stringContaining("settings") })
	})

	it("puts channels that need nothing at the vendor first", () => {
		expect(orderChannels([slack, viber, whatsapp, telegram]).map(({ id }) => id)).toEqual([
			"telegram",
			"slack",
			"whatsapp",
			"viber",
		])
	})

	it("ties a refusal to the field it names", () => {
		const fields = ["token", "environment", "application_id", "signing_secret"]
		expect(refusalField("The signing secret does not match.", fields)).toBe("signing_secret")
		expect(refusalField("Active agent or environment not found.", fields)).toBe("environment")
		expect(refusalField("Slack refused the request.", fields)).toBeNull()
	})
})

it("never creates another channel vault when the list repeats a page", async () => {
	const sent = stubApi(({ method }) =>
		method === "POST"
			? { status: 201, body: vault("vlt_new", "Channel credentials") }
			: { body: { data: [], next_page: "again" } },
	)
	await expect(findOrCreateChannelVault(new AbortController().signal)).rejects.toThrow(/page/i)
	expect(sent.map(({ method }) => method)).toEqual(["GET", "GET"])
})

it("only creates a channel vault after reaching the end of the list", async () => {
	let pages = 0
	const sent = stubApi(({ method }) =>
		method === "POST"
			? { status: 201, body: vault("vlt_new", "Channel credentials") }
			: { body: { data: [], next_page: String(++pages) } },
	)
	await expect(findOrCreateChannelVault(new AbortController().signal)).rejects.toThrow(/vault/i)
	expect(posts(sent, "/v1/vaults")).toEqual([])
})

describe("adding a channel", () => {
	it("stores a Telegram token in a new channel vault and opens the created channel", async () => {
		const token = "123456:telegram-fixture-token"
		const sent = stubApi((request) => {
			const path = pathOf(request)
			if (path.startsWith("/v1/catalog_entries/")) {
				return { body: entryOf(path.slice("/v1/catalog_entries/".length)) }
			}
			if (path === "/v1/environments") {
				return {
					body: {
						data: [environment("env_newest", "Newest"), environment("env_older", "Older")],
						next_page: null,
					},
				}
			}
			if (path === "/v1/vaults" && request.method === "POST") {
				return { status: 201, body: vault("vlt_new", "Channel credentials") }
			}
			if (path === "/v1/vaults/vlt_new/catalog_credentials") {
				return { status: 201, body: { id: "vcr_token" } }
			}
			if (path === "/v1/inbound_channels") {
				return { status: 201, body: created("telegram") }
			}
			return { body: { data: [], next_page: null } }
		})
		const view = await mountAdd({
			agent,
			source: "telegram",
			back: "/agents/agt_channel?view=channels",
			backLabel: "Channels",
		})
		await view.findByRole("heading", { name: "Add Telegram channel" }, wait)
		const environments = await view.findByRole<HTMLSelectElement>(
			"combobox",
			{ name: "Environment" },
			wait,
		)
		await view.findByRole("option", { name: "Older" }, wait)
		expect(environments.value).toBe("")
		expect(view.getByRole<HTMLButtonElement>("button", { name: "Connect" }).disabled).toBe(true)
		fireEvent.change(environments, { target: { value: "env_older" } })
		expect(
			view.getByRole<HTMLSelectElement>("combobox", { name: "Vault for the token" }).value,
		).toBe("")
		expect(view.queryByLabelText(/app ID|signing secret/u)).toBeNull()
		await type(view.getByLabelText<HTMLInputElement>("Telegram bot token"), token)
		await submit(view.container.querySelector("form"))
		await waitFor(
			() => expect(view.location().url).toBe(`/agents/${agent}?view=channels&channel=${channelId}`),
			wait,
		)
		expect(posts(sent, "/v1/vaults").map(({ body }) => body)).toEqual([
			{ display_name: "Channel credentials" },
		])
		expect(posts(sent, "/v1/vaults/vlt_new/catalog_credentials").map(({ body }) => body)).toEqual([
			{ service: "telegram", credential: "bot_token", token },
		])
		expect(posts(sent, "/v1/inbound_channels").map(({ body }) => body)).toEqual([
			{
				type: "telegram",
				agent_id: agent,
				environment_id: "env_older",
				credential: { vault_id: "vlt_new", credential_id: "vcr_token" },
			},
		])
		expect(view.container.innerHTML).not.toContain(token)
	})

	it("deletes the stored token and shows the refusal next to its field when create is refused", async () => {
		const token = "xoxb-slack-fixture-token"
		const secret = "slack-fixture-signing-secret"
		const sent = stubApi((request) => {
			const path = pathOf(request)
			if (path.startsWith("/v1/catalog_entries/")) {
				return { body: entryOf(path.slice("/v1/catalog_entries/".length)) }
			}
			if (path === "/v1/environments") {
				return { body: { data: [environment("env_newest", "Newest")], next_page: null } }
			}
			if (path === "/v1/vaults") {
				return {
					body: {
						data: [vault("vlt_other", "Team keys"), vault("vlt_channel", "Channel credentials")],
						next_page: null,
					},
				}
			}
			if (path === "/v1/vaults/vlt_channel/catalog_credentials") {
				return { status: 201, body: { id: "vcr_slack" } }
			}
			if (path === "/v1/inbound_channels") {
				return {
					status: 400,
					body: {
						error: {
							type: "invalid_request_error",
							message: `The signing secret ${secret} does not match the Slack app.`,
						},
					},
				}
			}
			return deletedToken("vcr_slack")
		})
		const view = await mountAdd({
			agent,
			source: "slack",
			back: "/agents/agt_channel?view=channels",
			backLabel: "Channels",
		})
		await view.findByRole("heading", { name: "Add Slack channel" }, wait)
		await click(await view.findByRole("button", { name: "I already have an app" }, wait))
		const vaults = view.getByRole<HTMLSelectElement>("combobox", { name: "Vault for the token" })
		await waitFor(() => expect(vaults.value).toBe("vlt_channel"), wait)
		await type(view.getByLabelText<HTMLInputElement>("Slack bot token"), token)
		await type(view.getByLabelText<HTMLInputElement>("Slack app ID"), " A0123 ")
		await type(view.getByLabelText<HTMLInputElement>("Slack signing secret"), secret)
		await submit(view.container.querySelector("form"))
		const refusal = await view.findByText(/does not match the Slack app/u, undefined, wait)
		expect(refusal.id).toBe("channel-signing_secret-error")
		expect(refusal.textContent).not.toContain(secret)
		expect(posts(sent, "/v1/vaults")).toEqual([])
		expect(posts(sent, "/v1/inbound_channels").map(({ body }) => body)).toEqual([
			{
				type: "slack",
				agent_id: agent,
				environment_id: "env_newest",
				credential: { vault_id: "vlt_channel", credential_id: "vcr_slack" },
				application_id: "A0123",
				signing_secret: secret,
			},
		])
		expect(
			sent.filter(({ method }) => method === "DELETE").map((request) => pathOf(request)),
		).toEqual(["/v1/vaults/vlt_channel/credentials/vcr_slack"])
		expect(view.container.innerHTML).not.toContain(token)
		expect(view.container.innerHTML).not.toContain(secret)
		expect(view.location().url).toBe("/agents/agt_channel?view=channels&channel=new")
		expect(button(view.container, "Connect").disabled).toBe(false)
	})

	const catalogCredentials = "/v1/vaults/vlt_channel/catalog_credentials"

	const mountTelegram = async (
		create: () => Promise<{ status?: number; body: unknown }>,
		remove?: () => { status: number; body: unknown },
	) => {
		const sent = stubApi((request) => {
			const path = pathOf(request)
			if (path.startsWith("/v1/catalog_entries/")) {
				return { body: telegram }
			}
			if (path === "/v1/environments") {
				return { body: { data: [environment("env_newest", "Newest")], next_page: null } }
			}
			if (path === "/v1/vaults") {
				return {
					body: { data: [vault("vlt_channel", "Channel credentials")], next_page: null },
				}
			}
			if (path === "/v1/vaults/vlt_channel/catalog_credentials") {
				return { status: 201, body: { id: "vcr_token" } }
			}
			if (request.method === "DELETE") {
				return remove?.() ?? deletedToken("vcr_token")
			}
			return path === "/v1/inbound_channels" ? create() : { status: 204, body: null }
		})
		const view = await mountAdd({
			agent,
			source: "telegram",
			back: "/agents/agt_channel?view=channels",
			backLabel: "Channels",
		})
		await type(
			await view.findByLabelText<HTMLInputElement>("Telegram bot token", undefined, wait),
			"123456:telegram-fixture-token",
		)
		await waitFor(() => expect(button(view.container, "Connect").disabled).toBe(false), wait)
		await submit(view.container.querySelector("form"))
		await waitFor(() => expect(posts(sent, "/v1/inbound_channels")).toHaveLength(1), wait)
		return { sent, view }
	}

	it.each([
		["the connection is lost", () => Promise.reject(new TypeError("Failed to fetch"))],
		[
			"the server fails",
			() =>
				Promise.resolve({
					status: 502,
					body: { error: { type: "api_error", message: "Bad gateway." } },
				}),
		],
	])("keeps the token of a channel that may exist when %s", async (_, create) => {
		const { sent, view } = await mountTelegram(create)
		await view.findByText(/The channel may have been added/u, undefined, wait)
		expect(sent.filter(({ method }) => method === "DELETE")).toEqual([])

		// The same values repeat both writes. An edited secret, or a try after a refusal, is a new request.
		const keys = async (count: number) => {
			await submit(view.container.querySelector("form"))
			await waitFor(() => expect(posts(sent, "/v1/inbound_channels")).toHaveLength(count), wait)
			await waitFor(() => expect(button(view.container, "Connect").disabled).toBe(false), wait)
			return [catalogCredentials, "/v1/inbound_channels"].map((path) =>
				posts(sent, path).at(-1)?.headers.get("idempotency-key"),
			)
		}
		const first = [catalogCredentials, "/v1/inbound_channels"].map((path) =>
			posts(sent, path)[0]?.headers.get("idempotency-key"),
		)
		expect(first[1]).toMatch(/^\S{1,128}$/u)
		expect(await keys(2)).toEqual(first)
		await type(
			view.getByLabelText<HTMLInputElement>("Telegram bot token"),
			"123456:telegram-another-token",
		)
		const edited = await keys(3)
		expect(edited[0]).not.toBe(first[0])
		expect(edited[1]).not.toBe(first[1])
	})

	it("retries only token removal after a refused create and accepts a missing token", async () => {
		let deletes = 0
		const { sent, view } = await mountTelegram(
			() =>
				Promise.resolve({
					status: 400,
					body: { error: { type: "invalid_request_error", message: "Not a bot." } },
				}),
			() => ({
				status: ++deletes === 1 ? 503 : 404,
				body: { error: { type: "api_error", message: "123456:telegram-fixture-token" } },
			}),
		)
		await view.findByText("Not a bot.", undefined, wait)
		expect(
			view.getByRole("link", { name: "Open credential in Vault (new tab)" }).getAttribute("href"),
		).toBe("/vaults/vlt_channel?credential=vcr_token")
		expect(view.container.textContent).toContain("The token may still be in the vault")
		expect(view.container.innerHTML).not.toContain("123456:telegram-fixture-token")
		expect(button(view.container, "Connect").disabled).toBe(true)
		await submit(view.container.querySelector("form"))
		await click(button(view.container, "Retry removal"))
		await waitFor(() => expect(button(view.container, "Connect").disabled).toBe(false), wait)
		expect(view.container.textContent).not.toContain("Retry removal")
		expect(sent.filter(({ method }) => method === "DELETE").map(pathOf)).toEqual(
			Array(2).fill("/v1/vaults/vlt_channel/credentials/vcr_token"),
		)
		expect(posts(sent, catalogCredentials)).toHaveLength(1)
		expect(posts(sent, "/v1/inbound_channels")).toHaveLength(1)
	})

	it("makes a new request after a refusal, whose stored token is gone", async () => {
		const { sent, view } = await mountTelegram(() =>
			Promise.resolve({
				status: 400,
				body: { error: { type: "invalid_request_error", message: "Not a bot." } },
			}),
		)
		await view.findByText("Not a bot.", undefined, wait)
		await submit(view.container.querySelector("form"))
		await waitFor(() => expect(posts(sent, "/v1/inbound_channels")).toHaveLength(2), wait)
		for (const path of [catalogCredentials, "/v1/inbound_channels"]) {
			const [first, second] = posts(sent, path).map(({ headers }) => headers.get("idempotency-key"))
			expect(first).toBeTruthy()
			expect(second).toBeTruthy()
			expect(second).not.toBe(first)
		}
	})

	it("keeps the token of a channel that may exist when the page is left during the save", async () => {
		const { sent, view } = await mountTelegram(
			() =>
				new Promise((_, reject) => {
					setTimeout(() => reject(new DOMException("Aborted", "AbortError")), 50)
				}),
		)
		await view.unmount()
		await new Promise((resolve) => {
			setTimeout(resolve, 100)
		})
		expect(sent.filter(({ method }) => method === "DELETE")).toEqual([])
	})

	it("creates a Slack channel before its app and opens the channel's page", async () => {
		let lost = true
		const sent = stubApi((request) => {
			const path = pathOf(request)
			if (path.startsWith("/v1/catalog_entries/")) {
				return { body: entryOf(path.slice("/v1/catalog_entries/".length)) }
			}
			if (path === "/v1/environments") {
				return { body: { data: [environment("env_newest", "Newest")], next_page: null } }
			}
			if (path === "/v1/inbound_channels") {
				if (lost) {
					lost = false
					throw new TypeError("Failed to fetch")
				}
				return { status: 201, body: { ...created("slack"), registration: { status: "pending" } } }
			}
			return { body: { data: [], next_page: null } }
		})
		const view = await mountAdd({
			agent,
			source: "slack",
			back: "/agents/agt_channel?view=channels",
			backLabel: "Channels",
		})
		await view.findByRole("heading", { name: "Add Slack channel" }, wait)
		expect(view.queryByLabelText(/bot token|signing secret|app ID/u)).toBeNull()
		await waitFor(
			() =>
				expect(view.getByRole<HTMLSelectElement>("combobox", { name: "Environment" }).value).toBe(
					"env_newest",
				),
			wait,
		)
		await click(button(view.container, "Create Slack app"))
		await view.findByText(/The channel may have been added/u, undefined, wait)
		await click(button(view.container, "Create Slack app"))
		await waitFor(
			() => expect(view.location().url).toBe(`/agents/${agent}?view=channels&channel=${channelId}`),
			wait,
		)
		const creates = posts(sent, "/v1/inbound_channels")
		const body = { type: "slack", agent_id: agent, environment_id: "env_newest" }
		expect(creates.map((request) => request.body)).toEqual([body, body])
		const [first, second] = creates.map(({ headers }) => headers.get("idempotency-key"))
		expect(first).toBeTruthy()
		expect(second).toBe(first)
		expect(sent.filter(({ path }) => path.includes("/vaults"))).toEqual([])
	})

	it("lists channels that need nothing at the vendor first and says which cannot be added", async () => {
		stubApi((request) => {
			const path = pathOf(request)
			if (path === "/v1/catalog_entries") {
				return {
					body: {
						data: [slack, twilio, viber, telegram].map(({ id, name }) => ({ id, name })),
						next_page: null,
					},
				}
			}
			return { body: entryOf(path.slice("/v1/catalog_entries/".length)) }
		})
		const view = await mountAdd({
			agent,
			back: "/agents/agt_channel?view=channels",
			backLabel: "Channels",
		})
		await view.findByRole("heading", { name: "Ready in one step" }, wait)
		const groups = [...view.container.querySelectorAll("section[aria-label]")].map((section) => [
			section.getAttribute("aria-label"),
			[...section.querySelectorAll("li")].map((item) => item.textContent),
		])
		expect(groups).toEqual([
			["Ready in one step", ["TelegramAdd"]],
			["A few steps at the vendor", ["SlackAdd", "TwilioAdd"]],
			["Not available yet", ["Viber"]],
		])
		expect(view.getByRole("link", { name: "Add Telegram channel" }).getAttribute("href")).toBe(
			`/agents/${agent}?view=channels&channel=new&channel_type=telegram`,
		)
		expect(view.getByRole("link", { name: "Add Twilio channel" }).getAttribute("href")).toBe(
			"/integrations?view=catalog&category=channel&channel=twilio",
		)
	})
})

describe("a created channel", () => {
	const slackChannel = {
		...created("slack"),
		registration: { status: "manual" },
		setup: {
			steps: ["Enter this address as the Request URL: " + receiver, "Open App Home."],
			values: { receiver_url: receiver },
			manifest: {
				format: "json",
				body: '{"display_information":{"name":"Inbox"}}',
				create_url: "https://api.slack.com/apps?new_app=1",
			},
		},
	}

	const stubChannel = (conversations: () => ReadonlyArray<object>) =>
		stubApi((request) => {
			const path = pathOf(request)
			if (path === `/v1/inbound_channels/${channelId}`) {
				return { body: slackChannel }
			}
			if (path === `/v1/inbound_channels/${channelId}/conversations`) {
				return { body: { data: conversations(), next_page: null } }
			}
			if (path === `/v1/inbound_channels/${channelId}/events`) {
				return { body: { data: [], next_page: null } }
			}
			return { body: slack }
		})

	const mountDetail = () =>
		mountView(`/agents/${agent}?view=channels&channel=${channelId}`, (container) =>
			BrowserHost.mountEffect(
				ChannelDetail,
				Effect.succeed({ agent, id: channelId, back: `/agents/${agent}?view=channels` }),
				container,
			),
		)

	it("shows what is left at the vendor with the receiver URL and the app manifest", async () => {
		stubChannel(() => [])
		const view = await mountDetail()
		await view.findByRole("heading", { name: "Slack channel" }, wait)
		expect(view.getByText("Finish setup at Slack")).toBeDefined()
		expect([...view.container.querySelectorAll("ol li")].map((item) => item.textContent)).toEqual(
			slackChannel.setup.steps,
		)
		const open = view.getByRole("link", { name: "Open in Slack" })
		expect(open.getAttribute("href")).toBe(slackChannel.setup.manifest.create_url)
		expect(open.getAttribute("target")).toBe("_blank")
		expect(view.getByRole("button", { name: "Copy app manifest" })).toBeDefined()
		expect(view.getByRole("button", { name: "Copy receiver URL" })).toBeDefined()
		expect(view.container.querySelector("pre")?.textContent).toBe(slackChannel.setup.manifest.body)
	})

	it("waits for the first message, then links its session", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] })
		let conversations: ReadonlyArray<object> = []
		const sent = stubChannel(() => conversations)
		const view = await mountDetail()
		await vi.waitFor(() => view.getByText("Waiting for the first message…"), wait)
		conversations = [
			{
				type: "channel_conversation",
				id: "chc_" + "1".repeat(48),
				channel_id: channelId,
				kind: "direct",
				session_id: "ses_first",
				last_activity_at: at,
			},
		]
		await click(button(view.container, "Check now"))
		await vi.waitFor(() => view.getByText("Connected — first message received"), wait)
		expect(view.getByRole("link", { name: "Open session" }).getAttribute("href")).toBe(
			"/sessions/ses_first",
		)
		const reads = sent.filter((request) => pathOf(request).endsWith("/conversations")).length
		await vi.advanceTimersByTimeAsync(30_000)
		expect(sent.filter((request) => pathOf(request).endsWith("/conversations")).length).toBe(reads)
	})

	it("asks for no setup once a message came in, and keeps the steps at hand", async () => {
		stubChannel(() => [
			{
				type: "channel_conversation",
				id: "chc_" + "1".repeat(48),
				channel_id: channelId,
				kind: "direct",
				session_id: "ses_first",
				last_activity_at: at,
			},
		])
		const view = await mountDetail()
		await view.findByText("Connected — first message received", undefined, wait)
		expect(view.queryByText("Still to do at Slack")).toBeNull()
		const steps = view.getByText("Setup steps at Slack").closest("details")
		expect(steps?.open).toBe(false)
		expect(steps?.textContent).toContain("Open App Home.")
	})

	it("stops waiting after a few minutes and checks again on demand", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] })
		const sent = stubChannel(() => [])
		const view = await mountDetail()
		await vi.waitFor(() => view.getByText("Waiting for the first message…"), wait)
		await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 10)
		await vi.waitFor(() => view.getByText("Stopped waiting for a first message."), wait)
		const reads = sent.filter((request) => pathOf(request).endsWith("/conversations")).length
		expect(reads).toBeGreaterThan(10)
		await vi.advanceTimersByTimeAsync(30_000)
		expect(sent.filter((request) => pathOf(request).endsWith("/conversations")).length).toBe(reads)
		await click(button(view.container, "Check again"))
		await vi.waitFor(() => view.getByText("Waiting for the first message…"), wait)
	})

	const pairingPath = `/v1/inbound_channels/${channelId}/pairing_codes`
	const stubPairing = (
		channel: typeof slackChannel & { readonly sender_vaults?: { readonly type: string } },
		entry: ChannelEntry,
		made: () => { readonly status?: number; readonly body: unknown },
	) =>
		stubApi((request) => {
			const path = pathOf(request)
			if (path === pairingPath) {
				return made()
			}
			if (path === `/v1/inbound_channels/${channelId}`) {
				return { body: channel }
			}
			if (path === "/v1/vaults") {
				return {
					body: {
						data: [
							vault("vlt_ada", "Ada"),
							vault("vlt_team", "Team"),
							{ ...vault("vlt_old", "Old"), archived_at: at },
						],
						next_page: null,
					},
				}
			}
			return path.startsWith("/v1/catalog_entries/")
				? { body: entry }
				: { body: { data: [], next_page: null } }
		})

	it("makes a pairing code for the ticked vaults and shows it once", async () => {
		const sent = stubPairing(slackChannel, slack, () => ({
			status: 201,
			body: {
				type: "channel_pairing_code",
				channel_id: channelId,
				code: "7KQM-3XWR",
				expires_at: "2026-12-14T00:10:00.000Z",
			},
		}))
		const view = await mountDetail()
		await click(await view.findByRole("button", { name: "Make a pairing code" }, wait))
		const ada = await view.findByRole("checkbox", { name: "Ada" }, wait)
		expect(view.queryByRole("checkbox", { name: "Old" })).toBeNull()
		expect(button(view.container, "Make code").disabled).toBe(true)
		await click(ada)
		await click(view.getByRole("checkbox", { name: "Team" }))
		await submit(view.getByRole("form", { name: "Make a pairing code" }))
		await view.findByText("7KQM-3XWR", undefined, wait)
		expect(view.getByRole("button", { name: "Copy pairing code" })).toBeDefined()
		expect(posts(sent, pairingPath).map(({ body }) => body)).toEqual([
			{ vault_ids: ["vlt_ada", "vlt_team"] },
		])
		await click(button(view.container, "Done"))
		expect(view.container.innerHTML).not.toContain("7KQM-3XWR")
		expect(view.getByRole("button", { name: "Make a pairing code" })).toBeDefined()
	})

	it("keeps the ticked vaults and the keyboard focus when a pairing code is refused", async () => {
		const message = "The channel already has 100 pairing codes nobody has used."
		stubPairing(slackChannel, slack, () => ({
			status: 409,
			body: { error: { type: "conflict_error", message } },
		}))
		const view = await mountDetail()
		await click(await view.findByRole("button", { name: "Make a pairing code" }, wait))
		await click(await view.findByRole("checkbox", { name: "Ada" }, wait))
		button(view.container, "Make code").focus()
		await submit(view.getByRole("form", { name: "Make a pairing code" }))
		await view.findByText(message, undefined, wait)
		expect(view.getByRole<HTMLInputElement>("checkbox", { name: "Ada" }).checked).toBe(true)
		const again = button(view.container, "Make code")
		expect(again.disabled).toBe(false)
		await vi.waitFor(() => expect(document.activeElement).toBe(again), wait)
	})

	it.each([
		[
			"its platform does not prove who wrote",
			slackChannel,
			{ ...slack, channel: { ...slack.channel, pairing_codes: false } },
		],
		[
			"each sender has their own vault",
			{ ...slackChannel, sender_vaults: { type: "create" } },
			slack,
		],
	])("offers no pairing code when %s", async (_, channel, entry) => {
		stubPairing(channel, entry, () => ({ body: null }))
		const view = await mountDetail()
		await view.findByRole("heading", { name: "Slack channel" }, wait)
		expect(view.getByRole("button", { name: "Copy receiver URL" })).toBeDefined()
		expect(view.container.textContent).not.toMatch(/pairing|Loading/u)
	})
})

describe("a pending channel", () => {
	const token = "xoxb-pending-fixture-token"
	const secret = "pending-fixture-signing-secret"
	const detail =
		"Finish the channel with its credential and signing secret by 2026-12-15T00:00:00.000Z, or it is deleted."
	const manifest = {
		format: "json",
		body: `{"settings":{"event_subscriptions":{"request_url":"${receiver}"}}}`,
		create_url: "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D",
	}
	const pending = {
		...created("slack"),
		bot_user_id: undefined,
		registration: { status: "pending", detail },
		setup: {
			steps: ["Create the app from setup.manifest."],
			values: { receiver_url: receiver },
			manifest,
		},
	}
	const finished = {
		...created("slack"),
		registration: { status: "manual" },
		setup: {
			steps: ["Enter this address as the Request URL: " + receiver],
			values: { receiver_url: receiver },
			manifest,
		},
	}

	const stubPending = (
		finish: () => { readonly status?: number; readonly body: unknown },
		store?: (attempt: number) => { status: number; body: unknown },
		remove?: () => { status: number; body: unknown },
	) => {
		let writes = 0
		let done = false
		return stubApi((request) => {
			const path = pathOf(request)
			if (path === `/v1/inbound_channels/${channelId}`) {
				if (request.method === "POST") {
					const reply = finish()
					done = reply.status === undefined
					return reply
				}
				return { body: done ? finished : pending }
			}
			if (path === `/v1/inbound_channels/${channelId}/conversations`) {
				return { body: { data: [], next_page: null } }
			}
			if (path === "/v1/vaults") {
				return {
					body: { data: [vault("vlt_channel", "Channel credentials")], next_page: null },
				}
			}
			if (path === "/v1/vaults/vlt_channel/catalog_credentials") {
				return store?.(++writes) ?? { status: 201, body: { id: "vcr_slack" } }
			}
			if (request.method === "DELETE") {
				return remove?.() ?? deletedToken("vcr_slack")
			}
			return { body: slack }
		})
	}

	const mountPending = () =>
		mountView(`/agents/${agent}?view=channels&channel=${channelId}`, (container) =>
			BrowserHost.mountEffect(
				ChannelDetail,
				Effect.succeed({ agent, id: channelId, back: `/agents/${agent}?view=channels` }),
				container,
			),
		)

	it("offers a retry when the catalog lookup for a pending channel fails", async () => {
		let down = true
		stubApi((request) => {
			if (pathOf(request) === `/v1/inbound_channels/${channelId}`) {
				return { body: pending }
			}
			return down
				? {
						status: 503,
						body: {
							type: "error",
							error: { type: "service_unavailable", message: "Catalog temporarily unavailable." },
						},
					}
				: { body: slack }
		})
		const view = await mountPending()
		await view.findByText(/Catalog temporarily unavailable/, undefined, wait)
		down = false
		await click(view.getByRole("button", { name: "Retry setup" }))
		await view.findByLabelText("Slack bot token", undefined, wait)
	})
	it("does not wait for a message when webhook registration failed", async () => {
		const sent = stubApi((request) => {
			if (pathOf(request) === `/v1/inbound_channels/${channelId}`) {
				return {
					body: {
						...created("telegram"),
						registration: { status: "failed", detail: "Vendor refused the webhook." },
					},
				}
			}
			if (pathOf(request) === "/v1/catalog_entries/telegram") {
				return { body: telegram }
			}
			return { body: { data: [], next_page: null } }
		})
		const view = await mountPending()
		await view.findByText("Vendor refused the webhook.", undefined, wait)
		expect(view.queryByText(/Nothing is left to do/)).toBeNull()
		expect(view.queryByText(/Waiting for the first message/)).toBeNull()
		expect(sent.some((request) => pathOf(request).endsWith("/conversations"))).toBe(false)
	})
	const fillFinish = async (view: Awaited<ReturnType<typeof mountPending>>) => {
		await type(
			await view.findByLabelText<HTMLInputElement>("Slack bot token", undefined, wait),
			token,
		)
		await type(view.getByLabelText<HTMLInputElement>("Slack signing secret"), secret)
		await submit(view.getByRole("form", { name: "Finish the channel" }))
	}

	it("reuses a lost credential write until the token changes or the channel rejects it", async () => {
		let finishedAttempts = 0
		const sent = stubPending(
			() => ({
				status: 400,
				body: {
					error: {
						type: "invalid_request_error",
						message: `Signing secret refused ${++finishedAttempts}`,
					},
				},
			}),
			(attempt) =>
				attempt <= 3
					? {
							status: 503,
							body: {
								type: "error",
								error: { type: "service_unavailable", message: `Store interrupted ${attempt}` },
							},
						}
					: { status: 201, body: { id: "vcr_slack" } },
		)
		const view = await mountPending()
		const keys = () =>
			posts(sent, "/v1/vaults/vlt_channel/catalog_credentials").map(({ headers }) =>
				headers.get("idempotency-key"),
			)
		await fillFinish(view)
		await view.findByText(/Store interrupted 1/, undefined, wait)
		await fillFinish(view)
		await view.findByText(/Store interrupted 2/, undefined, wait)
		expect(keys()[0]).toBeTruthy()
		expect(keys()[1]).toBe(keys()[0])
		const retry = async () => {
			await type(view.getByLabelText<HTMLInputElement>("Slack bot token"), "another-token")
			await type(view.getByLabelText<HTMLInputElement>("Slack signing secret"), secret)
			await submit(view.getByRole("form", { name: "Finish the channel" }))
		}
		await retry()
		await view.findByText(/Store interrupted 3/, undefined, wait)
		expect(keys()[2]).not.toBe(keys()[1])
		await retry()
		await view.findByText(/Signing secret refused 1/, undefined, wait)
		expect(keys()[3]).toBe(keys()[2])
		await retry()
		await view.findByText(/Signing secret refused 2/, undefined, wait)
		expect(keys()[4]).not.toBe(keys()[3])
	})
	it("shows the link, the manifest, the expiry and the finish form, and does not wait yet", async () => {
		const sent = stubPending(() => ({ body: finished }))
		const view = await mountPending()
		await view.findByRole("heading", { name: "Set up the Slack app" }, wait)
		expect(view.getByText("Waiting for the Slack app")).toBeDefined()
		expect(
			[...view.container.querySelectorAll("h3")].map((heading) => heading.textContent),
		).toEqual(["Create the app", "Install it to your workspace", "Finish"])
		const open = view.getByRole("link", { name: "Create the app in Slack" })
		expect(open.getAttribute("href")).toBe(manifest.create_url)
		expect(open.getAttribute("target")).toBe("_blank")
		expect(view.getByRole("button", { name: "Copy manifest" })).toBeDefined()
		expect(view.container.querySelector("pre")?.textContent).toBe(manifest.body)
		expect(view.getByText(detail)).toBeDefined()
		const fields = await view.findByRole("form", { name: "Finish the channel" }, wait)
		expect([...fields.querySelectorAll("input")].map((input) => [input.name, input.type])).toEqual([
			["token", "password"],
			["signing_secret", "password"],
		])
		expect(view.queryByText("Waiting for the first message…")).toBeNull()
		expect(view.queryByText(/Still to do at/u)).toBeNull()
		expect(sent.filter((request) => pathOf(request).endsWith("/conversations"))).toEqual([])
	})

	it("stores the token, finishes the channel with it, then waits for the first message", async () => {
		const sent = stubPending(() => ({ body: finished }))
		const view = await mountPending()
		await fillFinish(view)
		await view.findByText("Waiting for the first message…", undefined, wait)
		expect(view.queryByRole("heading", { name: "Set up the Slack app" })).toBeNull()
		expect(view.getByText("Finish setup at Slack")).toBeDefined()
		expect(
			posts(sent, "/v1/vaults/vlt_channel/catalog_credentials").map(({ body }) => body),
		).toEqual([{ service: "slack", credential: "bot_token", token }])
		expect(posts(sent, `/v1/inbound_channels/${channelId}`).map(({ body }) => body)).toEqual([
			{
				credential: { vault_id: "vlt_channel", credential_id: "vcr_slack" },
				signing_secret: secret,
			},
		])
		expect(view.container.innerHTML).not.toContain(token)
		expect(view.container.innerHTML).not.toContain(secret)
	})

	it("keeps the token when the answer to a finish is lost", async () => {
		const sent = stubPending(() => {
			throw new TypeError("Failed to fetch")
		})
		const view = await mountPending()
		await fillFinish(view)
		await view.findByText(/The channel may have been finished/u, undefined, wait)
		expect(sent.filter(({ method }) => method === "DELETE")).toEqual([])
	})

	it.each([
		deletedToken("vcr_slack"),
		{ status: 404, body: { error: { type: "not_found_error", message: "Credential not found." } } },
	])("retries only token removal after a refused finish ($status)", async (reply) => {
		let deletes = 0
		const sent = stubPending(
			() => ({
				status: 400,
				body: { error: { type: "invalid_request_error", message: "Signing secret refused." } },
			}),
			undefined,
			() =>
				++deletes === 1
					? { status: 403, body: { error: { type: "api_error", message: token + secret } } }
					: reply,
		)
		const view = await mountPending()
		await fillFinish(view)
		await view.findByText("Signing secret refused.", undefined, wait)
		expect(
			view.getByRole("link", { name: "Open credential in Vault (new tab)" }).getAttribute("href"),
		).toBe("/vaults/vlt_channel?credential=vcr_slack")
		expect(view.container.textContent).toContain("The token may still be in the vault")
		expect(view.container.innerHTML).not.toContain(token)
		expect(view.container.innerHTML).not.toContain(secret)
		expect(button(view.container, "Finish").disabled).toBe(true)
		await submit(view.getByRole("form", { name: "Finish the channel" }))
		await click(button(view.container, "Retry removal"))
		await waitFor(() => expect(button(view.container, "Finish").disabled).toBe(false), wait)
		expect(view.container.textContent).not.toContain("Retry removal")
		expect(sent.filter(({ method }) => method === "DELETE").map(pathOf)).toEqual(
			Array(2).fill("/v1/vaults/vlt_channel/credentials/vcr_slack"),
		)
		expect(posts(sent, "/v1/vaults/vlt_channel/catalog_credentials")).toHaveLength(1)
		expect(posts(sent, `/v1/inbound_channels/${channelId}`)).toHaveLength(1)
	})

	it("shows a refused finish next to its field and removes the stored token", async () => {
		const sent = stubPending(() => ({
			status: 400,
			body: {
				error: {
					type: "invalid_request_error",
					message: `The signing secret ${secret} does not match the Slack app.`,
				},
			},
		}))
		const view = await mountPending()
		await fillFinish(view)
		const refusal = await view.findByText(/does not match the Slack app/u, undefined, wait)
		expect(refusal.id).toBe("finish-signing_secret-error")
		expect(refusal.textContent).not.toContain(secret)
		expect(
			sent.filter(({ method }) => method === "DELETE").map((request) => pathOf(request)),
		).toEqual(["/v1/vaults/vlt_channel/credentials/vcr_slack"])
		expect(view.getByRole("heading", { name: "Set up the Slack app" })).toBeDefined()
		expect(button(view.container, "Finish").disabled).toBe(false)
		expect(view.container.innerHTML).not.toContain(token)
	})
})

it("lists the agent's own channels with their status and last message", async () => {
	const other = "inc_" + "b".repeat(24)
	stubApi((request) => {
		const path = pathOf(request)
		if (path === "/v1/inbound_channels") {
			return {
				body: {
					data: [
						{
							...created("slack"),
							registration: { status: "manual" },
							setup: { steps: ["Enter the Request URL."], values: {} },
						},
						{ ...created("telegram"), id: other, agent_id: "agt_other" },
					],
					next_page: null,
				},
			}
		}
		if (path === `/v1/inbound_channels/${channelId}/conversations`) {
			return { body: { data: [], next_page: null } }
		}
		return { body: entryOf(path.slice("/v1/catalog_entries/".length)) }
	})
	const view = await mountView(`/agents/${agent}?view=channels`, (container) =>
		BrowserHost.mountEffect(AgentChannels, Effect.succeed({ agent }), container),
	)
	const link = await view.findByRole("link", { name: "Slack" }, wait)
	expect(link.getAttribute("href")).toBe(`/agents/${agent}?view=channels&channel=${channelId}`)
	expect(view.getByText("Finish setup at the vendor")).toBeDefined()
	expect(view.getByText("No messages yet")).toBeDefined()
	expect(view.queryByText("Telegram")).toBeNull()
	expect(view.getByRole("link", { name: "Add channel" }).getAttribute("href")).toBe(
		`/agents/${agent}?view=channels&channel=new`,
	)
})

it("lists two channels of one type, each linking to its own page", async () => {
	const second = "inc_" + "c".repeat(24)
	stubApi((request) => {
		const path = pathOf(request)
		if (path === "/v1/inbound_channels") {
			return {
				body: {
					data: [
						{ ...created("slack"), registration: { status: "manual" } },
						{ ...created("slack"), id: second, registration: { status: "manual" } },
					],
					next_page: null,
				},
			}
		}
		if (path.endsWith("/conversations")) {
			return { body: { data: [], next_page: null } }
		}
		return { body: entryOf(path.slice("/v1/catalog_entries/".length)) }
	})
	const view = await mountView(`/agents/${agent}?view=channels`, (container) =>
		BrowserHost.mountEffect(AgentChannels, Effect.succeed({ agent }), container),
	)
	await waitFor(() => expect(view.getAllByRole("link", { name: "Slack" })).toHaveLength(2), wait)
	expect(
		view.getAllByRole("link", { name: "Slack" }).map((link) => link.getAttribute("href")),
	).toEqual([
		`/agents/${agent}?view=channels&channel=${channelId}`,
		`/agents/${agent}?view=channels&channel=${second}`,
	])
	expect(view.queryByText(/Could not load this section/u)).toBeNull()
})

it("adds a Telegram channel from the agent's page and waits for its first message", async () => {
	const token = "123456:telegram-route-token"
	const saved: JsonAgent = {
		type: "agent",
		metadata: {},
		draft: null,
		id: agent,
		version: 1,
		name: "Inbox",
		model: { id: "claude-sonnet-5-5" },
		system: null,
		description: null,
		mcp_servers: [],
		skills: [],
		subagents: null,
		tools: [],
		created_at: at,
		updated_at: at,
		archived_at: null,
	}
	let channels: ReadonlyArray<object> = []
	vi.stubGlobal(
		"EventSource",
		class {
			addEventListener(): void {}
			close(): void {}
		},
	)
	const sent = stubApi((request) => {
		const path = pathOf(request)
		switch (path) {
			case "/auth/session":
				return {
					status: 204,
					body: null,
					headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-dashboard-scope" },
				}
			case `/v1/agents/${agent}`:
				return { body: saved }
			case "/v1/catalog_entries":
				return {
					body: { data: [slack, telegram].map(({ id, name }) => ({ id, name })), next_page: null },
				}
			case "/v1/environments":
				return { body: { data: [environment("env_newest", "Newest")], next_page: null } }
			case "/v1/vaults":
				return request.method === "POST"
					? { status: 201, body: vault("vlt_new", "Channel credentials") }
					: { body: { data: [], next_page: null } }
			case "/v1/vaults/vlt_new/catalog_credentials":
				return { status: 201, body: { id: "vcr_token" } }
			case "/v1/inbound_channels":
				if (request.method === "POST") {
					channels = [{ ...created("telegram"), registration: { status: "registered" } }]
					return { status: 201, body: channels[0] }
				}
				return { body: { data: channels, next_page: null } }
			case `/v1/inbound_channels/${channelId}`:
				return { body: channels[0] }
			default:
				if (path.startsWith("/v1/catalog_entries/")) {
					return { body: entryOf(path.slice("/v1/catalog_entries/".length)) }
				}
				return { body: { data: [], next_page: null } }
		}
	})
	const view = await mountRoute(`/agents/${agent}`)
	const nav = await view.findByRole("navigation", { name: "Agent sections" }, wait)
	await click(within(nav).getByRole("link", { name: "Channels" }))
	await view.findByText("This agent is not on any channel yet.", undefined, wait)
	await click(view.getByRole("link", { name: "Add channel" }))
	await click(await view.findByRole("link", { name: "Add Telegram channel" }, wait))
	await view.findByRole("heading", { name: "Add Telegram channel" }, wait)
	await waitFor(
		() =>
			expect(view.getByRole<HTMLSelectElement>("combobox", { name: "Environment" }).value).toBe(
				"env_newest",
			),
		wait,
	)
	await type(view.getByLabelText<HTMLInputElement>("Telegram bot token"), token)
	await submit(view.container.querySelector("main form"))
	await view.findByRole("heading", { name: "Telegram channel" }, wait)
	expect(view.location().url).toBe(`/agents/${agent}?view=channels&channel=${channelId}`)
	expect(view.getByText("Registered with Telegram")).toBeDefined()
	expect(
		view.getByText("Nothing is left to do at Telegram. Message the bot to try it."),
	).toBeDefined()
	await view.findByText("Waiting for the first message…", undefined, wait)
	expect(posts(sent, "/v1/inbound_channels")).toHaveLength(1)
	expect(document.body.innerHTML).not.toContain(token)
})

it("opens the channel flow with an agent picker from the Integration catalog", async () => {
	stubApi((request) => {
		const path = pathOf(request)
		if (path === "/auth/session") {
			return {
				status: 204,
				body: null,
				headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-dashboard-scope" },
			}
		}
		if (path.startsWith("/v1/catalog_entries/")) {
			return { body: entryOf(path.slice("/v1/catalog_entries/".length)) }
		}
		return { body: { data: [], next_page: null } }
	})
	const view = await mountRoute("/integrations?view=catalog&category=channel")
	const setup = await view.findByRole("link", { name: "Set up Slack channel" }, wait)
	expect(setup.getAttribute("href")).toBe(
		"/integrations?view=catalog&category=channel&channel=slack",
	)
	expect(view.getByRole("link", { name: "Set up Telegram channel" })).toBeDefined()
	await click(setup)
	await view.findByRole("heading", { name: "Add Slack channel" }, wait)
	expect(view.getByRole("combobox", { name: "Agent" })).toBeDefined()
	expect(view.getByRole("link", { name: "Integration catalog" })).toBeDefined()
	await view.navigate("/integrations?view=catalog&category=channel&channel=twilio")
	await view.findByRole("heading", { name: "Twilio channel" }, wait)
})

it("directs an old link to the current agent without opening that channel here", async () => {
	const sent = stubApi((request) => {
		if (pathOf(request) === `/v1/inbound_channels/${channelId}`) {
			return {
				body: {
					...created("telegram"),
					agent_id: "agt_new",
					registration: { status: "registered" },
				},
			}
		}
		return { body: { data: [], next_page: null } }
	})
	const view = await mountView(`/agents/${agent}?view=channels&channel=${channelId}`, (container) =>
		BrowserHost.mountEffect(
			ChannelDetail,
			Effect.succeed({ agent, id: channelId, back: `/agents/${agent}?view=channels` }),
			container,
		),
	)
	const open = await view.findByRole("link", { name: "Open channel on its current agent" }, wait)
	expect(open.getAttribute("href")).toBe(`/agents/agt_new?view=channels&channel=${channelId}`)
	expect(view.queryByRole("button", { name: "Revoke" })).toBeNull()
	expect(view.container.textContent).not.toContain(receiver)
	expect(sent.map(pathOf)).toEqual([`/v1/inbound_channels/${channelId}`])
})

describe("a channel set up by hand", () => {
	const custom = {
		...created("custom"),
		registration: { status: "manual" },
		setup: { steps: [], values: { receiver_url: receiver } },
	}
	const conversation = {
		type: "channel_conversation",
		id: "chc_" + "c".repeat(24),
		channel_id: channelId,
		session_id: "sess_bridge",
		last_activity_at: at,
	}
	const event = (seq: number, outcome: string, reason?: string) => ({
		type: "channel_event",
		id: "che_" + String(seq).repeat(24),
		channel_id: channelId,
		outcome,
		...(reason === undefined ? {} : { reason }),
		created_at: at,
	})
	const stubCustom = (events: ReadonlyArray<object>, conversations: ReadonlyArray<object>) =>
		stubApi((request) => {
			const path = pathOf(request)
			if (path === "/v1/inbound_channels") {
				return { body: { data: [custom], next_page: null } }
			}
			if (path === `/v1/inbound_channels/${channelId}`) {
				return { body: custom }
			}
			if (path === `/v1/inbound_channels/${channelId}/conversations`) {
				return { body: { data: conversations, next_page: null } }
			}
			if (path === `/v1/inbound_channels/${channelId}/events`) {
				return { body: { data: events, next_page: null } }
			}
			return { status: 404, body: { type: "error", error: { type: "not_found_error" } } }
		})

	it("reads as connected once a message came in, and names why its last reply failed", async () => {
		const sent = stubCustom(
			[event(2, "failed", "reply_refused"), event(1, "received")],
			[conversation],
		)
		const view = await mountView(
			`/agents/${agent}?view=channels&channel=${channelId}`,
			(container) =>
				BrowserHost.mountEffect(
					ChannelDetail,
					Effect.succeed({ agent, id: channelId, back: `/agents/${agent}?view=channels` }),
					container,
				),
		)
		await view.findByText("Connected — first message received", undefined, wait)
		await view.findByText(
			/The last delivery failed: the vendor refused the reply\./u,
			undefined,
			wait,
		)
		expect(view.getByText("Connected")).toBeDefined()
		expect(view.queryByText(/Finish setup/u)).toBeNull()
		expect(sent.filter((request) => pathOf(request).startsWith("/v1/catalog_entries"))).toEqual([])
	})

	it("names the limit that the last message was over", async () => {
		stubCustom([event(2, "failed", "message_too_long"), event(1, "received")], [conversation])
		const view = await mountView(
			`/agents/${agent}?view=channels&channel=${channelId}`,
			(container) =>
				BrowserHost.mountEffect(
					ChannelDetail,
					Effect.succeed({ agent, id: channelId, back: `/agents/${agent}?view=channels` }),
					container,
				),
		)
		const failure = await view.findByText(
			/The last delivery failed: the message was over 16,384 characters\./u,
			undefined,
			wait,
		)
		expect(failure).toBeDefined()
	})

	it.each([
		["agent_archived", /The last delivery failed: the agent is archived\./u],
		["workspace_paused", /The last delivery failed: the workspace is paused\./u],
		["turn_failed", /The last delivery failed: the agent's turn failed or was stopped/u],
	])("says what %s means", async (reason, text) => {
		stubCustom([event(2, "failed", reason), event(1, "received")], [conversation])
		const view = await mountView(
			`/agents/${agent}?view=channels&channel=${channelId}`,
			(container) =>
				BrowserHost.mountEffect(
					ChannelDetail,
					Effect.succeed({ agent, id: channelId, back: `/agents/${agent}?view=channels` }),
					container,
				),
		)
		const failure = await view.findByText(text, undefined, wait)
		expect(failure).toBeDefined()
	})

	it("says what open conversations run, changes it, and names one that could not move", async () => {
		let saved: "follow" | "keep" = "keep"
		let failing = false
		const refused =
			"Session sess_bridge cannot run on version 2 of its Agent: the store is archived."
		let answered = Promise.resolve()
		const sent = stubApi(async (request) => {
			const path = pathOf(request)
			if (path === `/v1/inbound_channels/${channelId}`) {
				if (request.method === "POST") {
					await answered
					if (failing) {
						return { status: 503, body: { error: { type: "api_error", message: "Try later" } } }
					}
					saved = saved === "keep" ? "follow" : "keep"
				}
				return {
					body: {
						...custom,
						agent_updates: saved,
						refused_agent_update: {
							session_id: "sess_bridge",
							agent_version: 2,
							message: refused,
							refused_at: at,
						},
					},
				}
			}
			return { body: { data: [], next_page: null } }
		})
		const view = await mountView(
			`/agents/${agent}?view=channels&channel=${channelId}`,
			(container) =>
				BrowserHost.mountEffect(
					ChannelDetail,
					Effect.succeed({ agent, id: channelId, back: `/agents/${agent}?view=channels` }),
					container,
				),
		)
		await view.findByText(/Open conversations stay on the version/u, undefined, wait)
		expect(view.container.textContent).not.toContain(refused)
		await click(view.getByRole("button", { name: "Follow the agent" }))
		await view.findByText(/move to the agent's current version/u, undefined, wait)
		expect(posts(sent, `/v1/inbound_channels/${channelId}`).map(({ body }) => body)).toEqual([
			{ agent_updates: "follow" },
		])
		expect(view.container.textContent).toContain(refused)
		expect(view.getByRole("link", { name: "Open session" }).getAttribute("href")).toBe(
			"/sessions/sess_bridge",
		)
		await waitFor(
			() =>
				expect(button(view.container, "Keep open conversations on their version").disabled).toBe(
					false,
				),
			wait,
		)
		const keep = button(view.container, "Keep open conversations on their version")
		failing = true
		let answer = () => {}
		answered = new Promise<void>((resolve) => {
			answer = resolve
		})
		await press(keep)
		const elsewhere = view.getByRole("link", { name: "Open session" })
		elsewhere.focus()
		answer()
		await view.findByText("Try later", undefined, wait)
		await settle()
		expect(document.activeElement).toBe(elsewhere)
		failing = false
		await click(keep)
		await view.findByText(/Open conversations stay on the version/u, undefined, wait)
		expect(view.container.textContent).not.toContain(refused)
	})

	it("lists the recent events with their reasons and loads the older ones on demand", async () => {
		const older = "che_" + "9".repeat(24)
		stubApi((request) => {
			const path = pathOf(request)
			if (path === `/v1/inbound_channels/${channelId}`) {
				return { body: custom }
			}
			if (path === `/v1/inbound_channels/${channelId}/conversations`) {
				return { body: { data: [conversation], next_page: null } }
			}
			if (path === `/v1/inbound_channels/${channelId}/events`) {
				return request.path.includes(`page=${older}`)
					? { body: { data: [event(1, "received")], next_page: null } }
					: {
							body: {
								data: [
									event(5, "postponed", "a_reason_from_later"),
									{ ...event(4, "replied"), session_id: "sess_bridge", sender: "U7" },
									event(3, "failed", "reply_refused"),
									event(2, "ignored", "sender_not_admitted"),
								],
								next_page: older,
							},
						}
			}
			return { status: 404, body: { type: "error", error: { type: "not_found_error" } } }
		})
		const view = await mountView(
			`/agents/${agent}?view=channels&channel=${channelId}`,
			(container) =>
				BrowserHost.mountEffect(
					ChannelDetail,
					Effect.succeed({ agent, id: channelId, back: `/agents/${agent}?view=channels` }),
					container,
				),
		)
		const table = await view.findByRole("table", { name: "Recent events" }, wait)
		const cells = () =>
			[...table.querySelectorAll("tbody tr")].map((row) =>
				[...row.querySelectorAll("td")].slice(0, 4).map((cell) => cell.textContent),
			)
		expect(cells()).toEqual([
			["postponed", "a_reason_from_later", "—", "—"],
			["Replied", "—", "U7", "Open session"],
			["Failed", "the vendor refused the reply", "—", "—"],
			["Ignored", "the sender is not admitted", "—", "—"],
		])
		expect(table.querySelector("a")?.getAttribute("href")).toBe("/sessions/sess_bridge")
		expect(view.queryByText(/The last delivery failed/u)).toBeNull()

		await click(button(view.container, "Load older events"))
		await waitFor(() => expect(cells()).toHaveLength(5), wait)
		expect(cells()[4]).toEqual(["Received", "—", "—", "—"])
		expect(view.queryByRole("button", { name: "Load older events" })).toBeNull()
	})

	it("shows no failure once a later reply went through", async () => {
		stubCustom([event(3, "replied"), event(2, "failed", "reply_refused")], [conversation])
		const view = await mountView(
			`/agents/${agent}?view=channels&channel=${channelId}`,
			(container) =>
				BrowserHost.mountEffect(
					ChannelDetail,
					Effect.succeed({ agent, id: channelId, back: `/agents/${agent}?view=channels` }),
					container,
				),
		)
		await view.findByText("Connected — first message received", undefined, wait)
		await waitFor(() => expect(view.queryByText(/The last delivery failed/u)).toBeNull(), wait)
	})

	it("is listed as connected with a message, and ready with nothing left to do", async () => {
		stubCustom([], [conversation])
		const view = await mountView(`/agents/${agent}?view=channels`, (container) =>
			BrowserHost.mountEffect(AgentChannels, Effect.succeed({ agent }), container),
		)
		await view.findByText("Connected", undefined, wait)
		expect(view.queryByText(/Finish setup/u)).toBeNull()
		await view.unmount()
		stubCustom([], [])
		const quiet = await mountView(`/agents/${agent}?view=channels`, (container) =>
			BrowserHost.mountEffect(AgentChannels, Effect.succeed({ agent }), container),
		)
		await quiet.findByText("Ready", undefined, wait)
		expect(quiet.queryByText(/Finish setup/u)).toBeNull()
	})
})

it.each(["complete", "partial", "unavailable"] as const)(
	"distinguishes %s channel activity from an empty channel",
	async (state) => {
		vi.useFakeTimers({ now: Date.parse(at), toFake: ["Date"] })
		let ready = state !== "unavailable"
		let reads = 0
		stubApi((request) => {
			const path = pathOf(request)
			if (path === "/v1/inbound_channels") {
				return {
					body: {
						data: [
							{
								...created("slack"),
								registration: { status: "manual" },
								setup: { steps: ["Enter the Request URL."], values: {} },
							},
						],
						next_page: null,
					},
				}
			}
			if (path.endsWith("/conversations")) {
				reads++
				if (!ready) {
					return { status: 503, body: { error: { message: "Unavailable" } } }
				}
				const page = new URL(request.path, "https://example.test").searchParams.get("page")
				return {
					body: {
						data: [
							{
								session_id: "sess_1",
								last_activity_at: page === null ? "2026-12-07T00:00:00.000Z" : at,
							},
						],
						next_page: page === null ? "next" : state === "partial" ? "another" : null,
					},
				}
			}
			return { body: entryOf(path.slice("/v1/catalog_entries/".length)) }
		})
		const view = await mountView(`/agents/${agent}?view=channels`, (container) =>
			BrowserHost.mountEffect(AgentChannels, Effect.succeed({ agent }), container),
		)
		await view.findByRole("link", { name: "Slack" }, wait)
		expect(view.queryByText("No messages yet")).toBeNull()
		expect(view.queryByText("Finish setup at the vendor")).toBeNull()
		if (!ready) {
			expect(view.getByText("Activity unavailable")).toBeDefined()
			ready = true
			await click(button(view.container, "Try again"))
		}
		await view.findByText("Connected", {}, wait)
		if (state === "partial") {
			expect(view.getByText("Latest message unknown")).toBeDefined()
			expect(view.queryByText("just now")).toBeNull()
			expect(reads).toBe(2)
		} else {
			expect(view.getByText("just now")).toBeDefined()
		}
	},
)

it("warns when the workspace channel list ends at the scan limit", async () => {
	let reads = 0
	stubApi(() => ({ body: { data: [], next_page: String(++reads) } }))
	const view = await mountView(`/agents/${agent}?view=channels`, (container) =>
		BrowserHost.mountEffect(AgentChannels, Effect.succeed({ agent }), container),
	)
	await waitFor(() => expect(reads).toBe(10), wait)
	expect(await view.findByText(/Only part of the workspace/u)).toBeDefined()
	expect(view.queryByText("This agent is not on any channel yet.")).toBeNull()
})

it.each([1, 10, 100])(
	"counts activity reads for %i matching channels with one long history",
	async (count) => {
		vi.useFakeTimers({ now: Date.parse(at), toFake: ["Date"] })
		const channels = Array.from({ length: count }, (_, index) => ({
			...created("slack"),
			id: "inc_" + index.toString(16).padStart(24, "0"),
		}))
		const sent = stubApi((request) => {
			const path = pathOf(request)
			if (path === "/v1/inbound_channels") {
				return { body: { data: channels, next_page: null } }
			}
			if (path.endsWith("/conversations")) {
				if (path !== "/v1/inbound_channels/" + channels[0]?.id + "/conversations") {
					return { body: { data: [], next_page: null } }
				}
				const page = new URL(request.path, "https://example.test").searchParams.get("page")
				return {
					body:
						page === null
							? {
									data: Array.from({ length: 100 }, (_, index) => ({
										session_id: "sess_" + index,
										last_activity_at: "2026-12-07T00:00:00.000Z",
									})),
									next_page: "older-ids",
								}
							: { data: [{ session_id: "sess_100", last_activity_at: at }], next_page: null },
				}
			}
			return { body: entryOf(path.slice("/v1/catalog_entries/".length)) }
		})
		const view = await mountView(`/agents/${agent}?view=channels`, (container) =>
			BrowserHost.mountEffect(AgentChannels, Effect.succeed({ agent }), container),
		)
		await view.findByText("just now", {}, wait)
		expect(view.queryAllByText("No messages yet")).toHaveLength(count - 1)
		expect(sent.filter((request) => pathOf(request) === "/v1/inbound_channels")).toHaveLength(1)
		expect(sent.filter((request) => pathOf(request).endsWith("/conversations"))).toHaveLength(
			count + 1,
		)
	},
)
