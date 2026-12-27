import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import type * as Terminal from "effect/Terminal"
import {
	ACTION_REQUIRED_EXIT_CODE,
	CONFLICT_EXIT_CODE,
	FAILURE_EXIT_CODE,
	INTERRUPTED_EXIT_CODE,
	USAGE_EXIT_CODE,
} from "../src/Errors.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunOptions, CliRunResult } from "./helpers/CliHarness.ts"

const TOKEN = "123456:telegram-fixture-token-do-not-print"
const SIGNING_SECRET = "slack-signing-secret-do-not-print"
const ORIGIN = "https://checkfu.example.com"
const CREATE_URL = "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D"
const EXPIRY =
	"Finish the channel with its credential and signing secret by 2026-12-15T00:00:00.000Z, or it is deleted."

interface Recorded {
	readonly method: string
	readonly path: string
	readonly body: string | undefined
}

interface ChannelTarget {
	readonly type: string
	readonly agent_id: string
	readonly environment_id: string
	readonly application_id?: string
}

interface FakeChannel extends ChannelTarget {
	readonly id: string
	readonly bot_user_id?: string
	readonly path: string
	readonly receiver_url: string
	readonly registration: { readonly status: string; readonly detail?: string }
	readonly setup: {
		readonly steps: ReadonlyArray<string>
		readonly values: Readonly<Record<string, string>>
		readonly manifest?: {
			readonly format: "json"
			readonly body: string
			readonly create_url?: string
		}
	}
}

interface FakeChannelsOptions {
	/** The answer to the token check when the token is not stored. */
	readonly tokenError?: {
		readonly message: string
		readonly status?: keyof typeof ERROR_TYPES
		readonly code?: string
	}
	readonly refuseCreate?: string
	readonly refuseFinish?: string
	readonly failRegistration?: string
	readonly withoutCreateUrl?: boolean
	readonly conversationAfterPolls?: number
}

const ERROR_TYPES = {
	400: "invalid_request_error",
	404: "not_found_error",
	409: "conflict_error",
	503: "service_unavailable",
} as const

const errorEnvelope = (message: string, status: keyof typeof ERROR_TYPES = 400, code?: string) =>
	Response.json(
		{
			type: "error",
			error: {
				type: ERROR_TYPES[status],
				message,
				...(code === undefined ? {} : { code }),
			},
			request_id: "req_channels_fixture",
		},
		{ status },
	)

const manualSetup = (path: string) => ({
	steps: ["Open the app's Event Subscriptions page.", `Paste ${ORIGIN}${path} as the Request URL.`],
	values: { receiver_url: `${ORIGIN}${path}` },
})

// The inbound channel service and the vendor token check need the network, so these routes are
// answered here; everything else goes to the in-memory API.
const fakeChannels = (options: FakeChannelsOptions = {}) => {
	const recorded: Array<Recorded> = []
	const channels: Array<FakeChannel> = []
	let polls = 0
	const intercept: NonNullable<CliRunOptions["interceptFetch"]> = async (next, request) => {
		const url = new URL(request.url)
		const body = request.method === "GET" ? undefined : await request.clone().text()
		recorded.push({ method: request.method, path: url.pathname, body })
		const catalog = /^\/v1\/vaults\/([^/]+)\/catalog_credentials$/u.exec(url.pathname)
		if (catalog !== null && request.method === "POST") {
			if (options.tokenError !== undefined) {
				const { message, status, code } = options.tokenError
				return errorEnvelope(message, status, code)
			}
			const input = JSON.parse(body ?? "{}") as { readonly token: string }
			const headers = new Headers({ "content-type": "application/json" })
			const authorization = request.headers.get("authorization")
			if (authorization !== null) {
				headers.set("authorization", authorization)
			}
			return next(
				new Request(`${url.origin}/v1/vaults/${catalog[1]}/credentials`, {
					method: "POST",
					headers,
					body: JSON.stringify({
						auth: {
							type: "static_secret",
							token: input.token,
							scope: { match: "prefix", targets: ["https://api.telegram.org/"] },
							send: { type: "path_prefix", prefix: "/bot{token}" },
						},
					}),
				}),
			)
		}
		if (url.pathname === "/v1/inbound_channels" && request.method === "GET") {
			return Response.json({ data: channels, next_page: null })
		}
		if (url.pathname === "/v1/inbound_channels" && request.method === "POST") {
			if (options.refuseCreate !== undefined) {
				return errorEnvelope(options.refuseCreate)
			}
			const input = JSON.parse(body ?? "{}") as ChannelTarget & { readonly credential?: object }
			const target: ChannelTarget = {
				type: input.type,
				agent_id: input.agent_id,
				environment_id: input.environment_id,
				...(input.application_id === undefined ? {} : { application_id: input.application_id }),
			}
			const id = `inc_${String(channels.length + 1).padStart(24, "0")}`
			const path = `/v1/incoming/${id}`
			const manual = input.type !== "telegram"
			if (input.credential === undefined) {
				const pending: FakeChannel = {
					...target,
					id,
					path,
					receiver_url: `${ORIGIN}${path}`,
					registration: { status: "pending", detail: EXPIRY },
					setup: {
						steps: [
							"Create the app from setup.manifest.",
							"Install the app.",
							"Finish the channel.",
						],
						values: { receiver_url: `${ORIGIN}${path}` },
						manifest: {
							format: "json",
							body: JSON.stringify({
								settings: { event_subscriptions: { request_url: `${ORIGIN}${path}` } },
							}),
							...(options.withoutCreateUrl === true ? {} : { create_url: CREATE_URL }),
						},
					},
				}
				channels.push(pending)
				return Response.json(pending, { status: 201 })
			}
			const channel: FakeChannel = {
				...target,
				id,
				bot_user_id: "B0123",
				path,
				receiver_url: `${ORIGIN}${path}`,
				registration:
					options.failRegistration === undefined
						? { status: manual ? "manual" : "registered" }
						: { status: "failed", detail: options.failRegistration },
				setup: manual ? manualSetup(path) : { steps: [], values: {} },
			}
			channels.push(channel)
			return Response.json(channel, { status: 201 })
		}
		const single = /^\/v1\/inbound_channels\/(inc_[0-9a-f]{24})$/u.exec(url.pathname)
		if (single !== null) {
			const index = channels.findIndex(({ id }) => id === single[1])
			const found = channels[index]
			if (found === undefined) {
				return errorEnvelope("Incoming channel not found.", 404)
			}
			if (request.method === "GET") {
				return Response.json(found)
			}
			if (found.registration.status !== "pending") {
				return errorEnvelope(
					"Only a pending channel takes credential, signing_secret, application_id or team_id. Delete the channel and create it again to change them.",
					409,
				)
			}
			if (options.refuseFinish !== undefined) {
				return errorEnvelope(options.refuseFinish)
			}
			const input = JSON.parse(body ?? "{}") as { readonly application_id?: string }
			const finished: FakeChannel = {
				...found,
				...(input.application_id === undefined ? {} : { application_id: input.application_id }),
				bot_user_id: "B0123",
				registration: { status: "manual" },
				setup: manualSetup(found.path),
			}
			channels[index] = finished
			return Response.json(finished)
		}
		const conversations = /^\/v1\/inbound_channels\/([^/]+)\/conversations$/u.exec(url.pathname)
		if (conversations !== null) {
			polls += 1
			const after = options.conversationAfterPolls
			return Response.json({
				data:
					after !== undefined && polls > after
						? [
								{
									type: "channel_conversation",
									id: `chc_${"0".repeat(48)}`,
									channel_id: conversations[1],
									kind: "direct",
									session_id: "sess_first_message",
									last_activity_at: "2026-12-14T00:00:00.000Z",
								},
							]
						: [],
				next_page: null,
			})
		}
		return next(request)
	}
	return {
		intercept,
		recorded,
		calls: (method: string, path: RegExp) =>
			recorded.filter((entry) => entry.method === method && path.test(entry.path)),
		get polls() {
			return polls
		},
	}
}

const key = (name: string, input?: string): Terminal.UserInput => ({
	input: input === undefined ? Option.none() : Option.some(input),
	key: { name, ctrl: false, meta: false, shift: false },
})

const typed = (text: string): ReadonlyArray<Terminal.UserInput> => [
	...text.split("").map((character) => key(character, character)),
	key("return"),
]

const listedCount = (result: CliRunResult) =>
	result.exitCode === 0
		? (JSON.parse(result.stdout) as { data: ReadonlyArray<unknown> }).data.length
		: 0

const setUp = (agents: ReadonlyArray<string>, environments: ReadonlyArray<string> = ["Cloud"]) =>
	Effect.gen(function* () {
		const cli = yield* makeTestServer()
		const ids: Record<string, string> = {}
		for (const name of agents) {
			const created = yield* cli.run(["agents", "create", "--name", name, "--model", "gpt-6.2-sol"])
			expect(created.exitCode, created.stderr).toBe(0)
			ids[name] = (JSON.parse(created.stdout) as { id: string }).id
		}
		for (const name of environments) {
			const created = yield* cli.run(["environments", "create", "--name", name])
			expect(created.exitCode, created.stderr).toBe(0)
			ids[name] = (JSON.parse(created.stdout) as { id: string }).id
		}
		for (const [resource, count] of [
			["agents", agents.length],
			["environments", environments.length],
		] as const) {
			yield* cli.run([resource, "list"]).pipe(
				Effect.repeat({
					schedule: Schedule.spaced("5 millis"),
					times: 200,
					until: (result) => listedCount(result) === count,
				}),
			)
		}
		return { cli, ids }
	})

const env = (extra: Record<string, string> = {}) => ({
	CHECKFU_API_KEY: "ck_cli_test_secret",
	CHECKFU_BASE_URL: "http://localhost:1337",
	...extra,
})

const expectNoSecrets = (result: CliRunResult) => {
	for (const secret of [TOKEN, SIGNING_SECRET]) {
		expect(result.stdout).not.toContain(secret)
		expect(result.stderr).not.toContain(secret)
		expect(result.errorMessage ?? "").not.toContain(secret)
	}
}

describe("checkfu channels add", () => {
	it.live("lists the catalog channels when no type is given without a terminal", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const result = yield* cli.run(["channels", "add"])
				expect(result.exitCode, result.stderr).toBe(0)
				const listed = JSON.parse(result.stdout) as ReadonlyArray<{ id: string; name: string }>
				expect(listed.map(({ id }) => id)).toEqual(expect.arrayContaining(["telegram", "slack"]))
			}),
		),
	)

	it.live(
		"stores a token from --token-env, creates the channel, and reports the first message",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { cli, ids } = yield* setUp(["Support"])
					const fake = fakeChannels({ conversationAfterPolls: 1 })
					const result = yield* cli.run(
						["channels", "add", "telegram", "--token-env", "BOT_TOKEN", "--timeout", "10"],
						{ env: env({ BOT_TOKEN: TOKEN }), interceptFetch: fake.intercept },
					)
					expect(result.exitCode, result.stderr).toBe(0)
					expectNoSecrets(result)
					const output = JSON.parse(result.stdout) as {
						type: string
						created: boolean
						channel: { id: string; registration: { status: string }; receiver_url: string }
						conversation: { session_id: string } | null
					}
					expect(output).toMatchObject({
						type: "channel_setup",
						created: true,
						channel: { registration: { status: "registered" } },
						conversation: { session_id: "sess_first_message" },
					})
					expect(output.channel.receiver_url).toBe(`${ORIGIN}/v1/incoming/${output.channel.id}`)
					expect(result.stderr).toContain("Send your bot a message now.")
					expect(result.stderr).toContain("First message arrived. Session: sess_first_message")

					const [stored] = fake.calls("POST", /catalog_credentials$/u)
					expect(JSON.parse(stored?.body ?? "{}")).toEqual({
						service: "telegram",
						credential: "bot_token",
						token: TOKEN,
					})
					const [created] = fake.calls("POST", /^\/v1\/inbound_channels$/u)
					expect(JSON.parse(created?.body ?? "{}")).toEqual({
						type: "telegram",
						agent_id: ids["Support"],
						environment_id: ids["Cloud"],
						credential: {
							vault_id: expect.stringMatching(/.+/u),
							credential_id: expect.stringMatching(/.+/u),
						},
					})
					const vaults = yield* cli.run(["vaults", "list"])
					expect(
						(
							JSON.parse(vaults.stdout) as { data: ReadonlyArray<{ display_name: string }> }
						).data.map(({ display_name }) => display_name),
					).toEqual(["Channel credentials"])
				}),
			),
	)

	it.live("reads the token from stdin without a terminal", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels()
				const result = yield* cli.run(["channels", "add", "telegram", "--no-wait"], {
					stdin: `${TOKEN}\n`,
					interceptFetch: fake.intercept,
				})
				expect(result.exitCode, result.stderr).toBe(0)
				expectNoSecrets(result)
				const [stored] = fake.calls("POST", /catalog_credentials$/u)
				expect((JSON.parse(stored?.body ?? "{}") as { token: string }).token).toBe(TOKEN)
				expect(fake.polls).toBe(0)
			}),
		),
	)

	it.live("names the flag for each input it cannot ask for without a terminal", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support", "Sales"], ["Cloud", "Staging"])
				const fake = fakeChannels()
				const options = { interceptFetch: fake.intercept }

				const agent = yield* cli.run(["channels", "add", "telegram"], options)
				expect(agent.exitCode).toBe(USAGE_EXIT_CODE)
				expect(agent.stderr).toContain("Pass --agent")

				const environment = yield* cli.run(
					["channels", "add", "telegram", "--agent", "support"],
					options,
				)
				expect(environment.exitCode).toBe(USAGE_EXIT_CODE)
				expect(environment.stderr).toContain("Pass --environment")

				const token = yield* cli.run(
					["channels", "add", "telegram", "--agent", "Support", "--environment", "Cloud"],
					options,
				)
				expect(token.exitCode).toBe(USAGE_EXIT_CODE)
				expect(token.stderr).toContain("Pass --token-env NAME")

				const slack = yield* cli.run(
					[
						"channels",
						"add",
						"slack",
						"--agent",
						"Support",
						"--environment",
						"Cloud",
						"--token-env",
						"BOT_TOKEN",
						"--signing-secret-env",
						"SIGNING_SECRET",
					],
					{ ...options, env: env({ BOT_TOKEN: TOKEN, SIGNING_SECRET }) },
				)
				expect(slack.exitCode).toBe(USAGE_EXIT_CODE)
				expect(slack.stderr).toContain("Pass --application-id")

				const half = yield* cli.run(
					[
						"channels",
						"add",
						"slack",
						"--agent",
						"Support",
						"--environment",
						"Cloud",
						"--token-env",
						"BOT_TOKEN",
					],
					{ ...options, env: env({ BOT_TOKEN: TOKEN }) },
				)
				expect(half.exitCode).toBe(USAGE_EXIT_CODE)
				expect(half.stderr).toContain("Pass --token-env and --signing-secret-env together")

				const pasted = yield* cli.run(
					[
						"channels",
						"add",
						"telegram",
						"--agent",
						"Support",
						"--environment",
						"Cloud",
						"--token-env",
						TOKEN,
						"--no-wait",
					],
					options,
				)
				expect(pasted.exitCode).toBe(USAGE_EXIT_CODE)
				expect(pasted.stderr).toContain(
					"The environment variable that --token-env names is not set. Pass the name of a variable, not the secret itself.",
				)
				expectNoSecrets(pasted)

				const setting = yield* cli.run(
					[
						"channels",
						"add",
						"telegram",
						"--agent",
						"Support",
						"--environment",
						"Cloud",
						"--token-env",
						"BOT_TOKEN",
						"--setting",
						"domian=example.com",
						"--no-wait",
					],
					{ ...options, env: env({ BOT_TOKEN: TOKEN }) },
				)
				expect(setting.exitCode).toBe(USAGE_EXIT_CODE)
				expect(setting.stderr).toContain("Telegram has no setting of that name.")
				expect(setting.stderr).not.toContain("domian")

				expect(fake.calls("POST", /./u)).toEqual([])
			}),
		),
	)

	it.live("asks for the agent and a hidden token in a terminal, and prints the setup", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli, ids } = yield* setUp(["Support", "Sales"])
				const fake = fakeChannels()
				const result = yield* cli.run(["channels", "add", "telegram", "--no-wait"], {
					stdinIsTerminal: true,
					stdoutIsTerminal: true,
					interceptFetch: fake.intercept,
					terminalInputs: [key("down"), key("return"), ...typed(TOKEN)],
				})
				expect(result.exitCode, result.stderr).toBe(0)
				expectNoSecrets(result)
				expect(result.stdout).toContain("Which agent?")
				expect(result.stdout).toContain("Registration: registered")
				expect(result.stdout).not.toContain("Still to do")
				const [created] = fake.calls("POST", /^\/v1\/inbound_channels$/u)
				const body = JSON.parse(created?.body ?? "{}") as { agent_id: string }
				expect([ids["Support"], ids["Sales"]]).toContain(body.agent_id)
				expect(result.stdout).toContain(`for agent `)
			}),
		),
	)

	it.live("connects a Slack app that exists, asking its app ID, and prints the steps left", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels()
				const result = yield* cli.run(
					[
						"channels",
						"add",
						"slack",
						"--no-wait",
						"--token-env",
						"BOT_TOKEN",
						"--signing-secret-env",
						"SIGNING_SECRET",
					],
					{
						env: env({ BOT_TOKEN: TOKEN, SIGNING_SECRET }),
						stdinIsTerminal: true,
						stdoutIsTerminal: true,
						interceptFetch: fake.intercept,
						terminalInputs: typed("A0123456789"),
					},
				)
				expect(result.exitCode, result.stderr).toBe(0)
				expectNoSecrets(result)
				const [stored] = fake.calls("POST", /catalog_credentials$/u)
				expect(JSON.parse(stored?.body ?? "{}")).toMatchObject({
					service: "slack",
					credential: "bot_token",
				})
				const [created] = fake.calls("POST", /^\/v1\/inbound_channels$/u)
				expect(JSON.parse(created?.body ?? "{}")).toMatchObject({
					type: "slack",
					application_id: "A0123456789",
					signing_secret: SIGNING_SECRET,
				})
				expect(result.stdout).toContain("Registration: manual")
				expect(result.stdout).toMatch(/Still to do at Slack:\n {2}1\. Open the app's Event/u)
				expect(result.stdout).toContain("  2. Paste https://checkfu.example.com/v1/incoming/")
			}),
		),
	)

	it.live("shows the existing channel on a re-run instead of creating another", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels()
				const options = { interceptFetch: fake.intercept }
				const first = yield* cli.run(
					["channels", "add", "telegram", "--token-env", "BOT_TOKEN", "--no-wait"],
					{ ...options, env: env({ BOT_TOKEN: TOKEN }) },
				)
				expect(first.exitCode, first.stderr).toBe(0)
				const again = yield* cli.run(["channels", "add", "telegram", "--no-wait"], options)
				expect(again.exitCode, again.stderr).toBe(0)
				const firstOutput = JSON.parse(first.stdout) as { channel: { id: string } }
				expect(JSON.parse(again.stdout)).toMatchObject({
					created: false,
					channel: { id: firstOutput.channel.id },
				})
				expect(again.stderr).toContain("Already added:")
				expect(fake.calls("POST", /catalog_credentials$/u)).toHaveLength(1)
				expect(fake.calls("POST", /^\/v1\/inbound_channels$/u)).toHaveLength(1)
			}),
		),
	)

	it.live("shows the vendor's refusal of the token with what to do next", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels({
					tokenError: {
						message: "Telegram did not accept the token (HTTP 401).",
						code: "credential_refused",
					},
				})
				const result = yield* cli.run(
					["channels", "add", "telegram", "--token-env", "BOT_TOKEN", "--no-wait"],
					{ env: env({ BOT_TOKEN: TOKEN }), interceptFetch: fake.intercept },
				)
				expect(result.exitCode).toBe(1)
				expectNoSecrets(result)
				expect(result.stderr).toContain("Telegram did not accept the token (HTTP 401).")
				expect(result.stderr).toContain(
					"The token was not stored. Copy it again from Telegram and run the command again.",
				)
				expect(fake.calls("POST", /^\/v1\/inbound_channels$/u)).toEqual([])
			}),
		),
	)

	for (const tokenError of [
		{ message: "The service could not be reached for a credential check." },
		{ message: "The token was not stored. Send it again.", status: 503 },
	] as const) {
		it.live(`does not ask for another token after "${tokenError.message}"`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const { cli } = yield* setUp(["Support"])
					const fake = fakeChannels({ tokenError })
					const result = yield* cli.run(
						["channels", "add", "telegram", "--token-env", "BOT_TOKEN", "--no-wait"],
						{ env: env({ BOT_TOKEN: TOKEN }), interceptFetch: fake.intercept },
					)
					expect(result.exitCode).not.toBe(0)
					expectNoSecrets(result)
					expect(result.stderr).toContain(tokenError.message)
					expect(result.stderr).not.toContain("Copy it again")
					expect(fake.calls("POST", /^\/v1\/inbound_channels$/u)).toEqual([])
				}),
			),
		)
	}

	it.live("removes the stored token when the channel is refused", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels({ refuseCreate: "Provide a signing secret for this channel." })
				const result = yield* cli.run(
					["channels", "add", "telegram", "--token-env", "BOT_TOKEN", "--no-wait"],
					{ env: env({ BOT_TOKEN: TOKEN }), interceptFetch: fake.intercept },
				)
				expect(result.exitCode).toBe(1)
				expect(result.stderr).toContain("Provide a signing secret for this channel.")
				expect(result.stderr).toContain("--signing-secret-env NAME")
				expect(fake.calls("DELETE", /\/credentials\/[^/]+$/u)).toHaveLength(1)
			}),
		),
	)

	it.live("fails without waiting when the channel's webhook was not registered", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const detail = "The deployment has no public API origin."
				const fake = fakeChannels({ failRegistration: detail })
				const options = { env: env({ BOT_TOKEN: TOKEN }), interceptFetch: fake.intercept }
				const result = yield* cli.run(
					["channels", "add", "telegram", "--token-env", "BOT_TOKEN", "--timeout", "30"],
					options,
				)
				expect(result.exitCode).toBe(FAILURE_EXIT_CODE)
				expectNoSecrets(result)
				const output = JSON.parse(result.stdout) as { channel: { id: string } }
				expect(output).toMatchObject({
					created: true,
					channel: { registration: { status: "failed", detail } },
					conversation: null,
				})
				expect(result.stderr).toContain(`Registration: failed (${detail})`)
				expect(result.stderr).toContain(
					`cannot receive messages: its webhook was not registered. ${detail} Revoke the channel with`,
				)
				expect(result.stderr).toContain(`inbound-channels revoke --channel-id ${output.channel.id}`)
				expect(fake.polls).toBe(0)

				const again = yield* cli.run(["channels", "add", "telegram", "--no-wait"], options)
				expect(again.exitCode).toBe(FAILURE_EXIT_CODE)
				expect(again.stderr).toContain("Already added:")
			}),
		),
	)

	it.live("stops waiting at the timeout and says how to wait again", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli, ids } = yield* setUp(["Support"])
				const fake = fakeChannels()
				const result = yield* cli.run(
					["channels", "add", "telegram", "--token-env", "BOT_TOKEN", "--timeout", "1"],
					{ env: env({ BOT_TOKEN: TOKEN }), interceptFetch: fake.intercept },
				)
				expect(result.exitCode).toBe(ACTION_REQUIRED_EXIT_CODE)
				expectNoSecrets(result)
				expect(JSON.parse(result.stdout)).toMatchObject({ created: true, conversation: null })
				expect(result.stderr).toContain("No message reached Telegram channel")
				expect(result.stderr).toContain(`channels add telegram --agent ${ids["Support"]}`)
				expect(fake.polls).toBe(1)
			}),
		),
	)

	it.live(
		"creates a Slack channel first, prints the link, takes the app's secrets and waits",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { cli, ids } = yield* setUp(["Support"])
					const fake = fakeChannels({ conversationAfterPolls: 1 })
					const result = yield* cli.run(["channels", "add", "slack", "--timeout", "10"], {
						stdinIsTerminal: true,
						stdoutIsTerminal: true,
						interceptFetch: fake.intercept,
						terminalInputs: [...typed(TOKEN), ...typed(SIGNING_SECRET)],
					})
					expect(result.exitCode, result.stderr).toBe(0)
					expectNoSecrets(result)
					const [created] = fake.calls("POST", /^\/v1\/inbound_channels$/u)
					expect(JSON.parse(created?.body ?? "{}")).toEqual({
						type: "slack",
						agent_id: ids["Support"],
						environment_id: ids["Cloud"],
					})
					const id = "inc_" + "1".padStart(24, "0")
					expect(result.stdout).toContain(
						`Added Slack channel ${id} for agent Support (${ids["Support"]}). It waits for its Slack app.`,
					)
					expect(result.stdout).toContain(
						`Open this link to create the Slack app with everything set: ${CREATE_URL}`,
					)
					expect(result.stdout).toContain(EXPIRY)
					expect(result.stdout).toContain("paste its bot token and signing secret here")
					expect(result.stdout.indexOf(CREATE_URL)).toBeLessThan(
						result.stdout.indexOf("Slack bot token"),
					)
					const [stored] = fake.calls("POST", /catalog_credentials$/u)
					expect(JSON.parse(stored?.body ?? "{}")).toEqual({
						service: "slack",
						credential: "bot_token",
						token: TOKEN,
					})
					const [finished] = fake.calls("POST", new RegExp(`^/v1/inbound_channels/${id}$`, "u"))
					expect(JSON.parse(finished?.body ?? "{}")).toEqual({
						credential: {
							vault_id: expect.stringMatching(/.+/u),
							credential_id: expect.stringMatching(/.+/u),
						},
						signing_secret: SIGNING_SECRET,
					})
					expect(result.stdout).toContain(`Finished Slack channel ${id}`)
					expect(result.stdout).toContain("Registration: manual")
					expect(result.stdout).toContain("First message arrived. Session: sess_first_message")
				}),
			),
		30_000,
	)

	it.live("keeps the channel ID when setup is interrupted after creating a pending channel", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels()
				const result = yield* cli.run(["channels", "add", "slack"], {
					stdinIsTerminal: true,
					stdoutIsTerminal: true,
					interceptFetch: fake.intercept,
					terminalInputs: [
						{ input: Option.none(), key: { name: "c", ctrl: true, meta: false, shift: false } },
					],
				})
				expect(result.exitCode, result.stderr).toBe(INTERRUPTED_EXIT_CODE)
				expect(result.stderr).toContain("Channel inc_000000000000000000000001 is still pending")
				expect(result.stderr).not.toContain("Nothing was created")
				expect(fake.calls("POST", /.*/u).map(({ path }) => path)).toEqual(["/v1/inbound_channels"])
			}),
		),
	)

	it.live("stops after the link without a terminal and prints the command that finishes it", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels()
				const result = yield* cli.run(["channels", "add", "slack"], {
					interceptFetch: fake.intercept,
				})
				expect(result.exitCode, result.stderr).toBe(0)
				const id = "inc_" + "1".padStart(24, "0")
				const command = `channels finish ${id} --token-env SLACK_BOT_TOKEN --signing-secret-env SLACK_SIGNING_SECRET`
				const output = JSON.parse(result.stdout) as { finish_command: string }
				expect(output).toMatchObject({
					type: "channel_setup",
					created: true,
					channel: { id, registration: { status: "pending", detail: EXPIRY } },
					conversation: null,
				})
				expect(output.finish_command).toMatch(new RegExp(`${command}$`, "u"))
				expect(result.stderr).toContain(`create the Slack app with everything set: ${CREATE_URL}`)
				expect(result.stderr).toContain(`set those two variables and run: `)
				expect(result.stderr).toContain(command)
				expect(fake.calls("POST", /catalog_credentials$/u)).toEqual([])
				expect(fake.calls("POST", /^\/v1\/inbound_channels\/inc_/u)).toEqual([])
				expect(fake.polls).toBe(0)
			}),
		),
	)

	it.live("never attaches a token to a pending channel in another environment", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"], ["Stage", "Prod"])
				const fake = fakeChannels()
				const options = {
					interceptFetch: fake.intercept,
					env: env({ T: TOKEN, S: SIGNING_SECRET }),
				}
				const args = ["channels", "add", "slack", "--environment"]
				const first = yield* cli.run([...args, "Stage"], options)
				expect(first.exitCode, first.stderr).toBe(0)
				const result = yield* cli.run(
					[
						...args,
						"Prod",
						"--token-env",
						"T",
						"--signing-secret-env",
						"S",
						"--application-id",
						"A0123",
						"--no-wait",
					],
					options,
				)
				expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
				expect(result.stderr).toContain("--environment")
				expectNoSecrets(result)
				expect(fake.calls("POST", /.*/u).map(({ path }) => path)).toEqual(["/v1/inbound_channels"])
				const same = yield* cli.run([...args, "Stage"], options)
				expect(same.exitCode, same.stderr).toBe(0)
				expect(JSON.parse(same.stdout)).toMatchObject({ created: false })
			}),
		),
	)

	it.live("keeps the chosen vault when following the printed finish command", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels()
				const vault = yield* cli.run(["vaults", "create", "--display-name", "Dedicated"])
				expect(vault.exitCode, vault.stderr).toBe(0)
				const { id } = JSON.parse(vault.stdout) as { id: string }
				const options = {
					interceptFetch: fake.intercept,
					env: env({ SLACK_BOT_TOKEN: TOKEN, SLACK_SIGNING_SECRET: SIGNING_SECRET }),
				}
				const first = yield* cli.run(["channels", "add", "slack", "--vault", id], options)
				expect(first.exitCode, first.stderr).toBe(0)
				const output = JSON.parse(first.stdout) as { finish_command: string }
				const result = yield* cli.run(output.finish_command.split(" ").slice(1), options)
				expect(result.exitCode, result.stderr).toBe(0)
				expectNoSecrets(result)
				expect(fake.calls("POST", /catalog_credentials$/u).map(({ path }) => path)).toEqual([
					`/v1/vaults/${id}/catalog_credentials`,
				])
			}),
		),
	)

	it.live("resumes a pending channel on a re-run and writes the manifest when asked", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels({ withoutCreateUrl: true })
				const files: Record<string, string> = {}
				const first = yield* cli.run(
					["channels", "add", "slack", "--manifest-out", "slack-app.json"],
					{ interceptFetch: fake.intercept, files },
				)
				expect(first.exitCode, first.stderr).toBe(0)
				const id = "inc_" + "1".padStart(24, "0")
				expect(JSON.parse(files["slack-app.json"] ?? "{}")).toEqual({
					settings: {
						event_subscriptions: { request_url: `${ORIGIN}/v1/incoming/${id}` },
					},
				})
				expect(first.stderr).toContain("Wrote the Slack app manifest to slack-app.json.")

				const again = yield* cli.run(["channels", "add", "slack", "--no-wait"], {
					stdinIsTerminal: true,
					stdoutIsTerminal: true,
					interceptFetch: fake.intercept,
					terminalInputs: [...typed(TOKEN), ...typed(SIGNING_SECRET)],
				})
				expect(again.exitCode, again.stderr).toBe(0)
				expectNoSecrets(again)
				expect(again.stdout).toContain(`Resuming Slack channel ${id}`)
				expect(again.stdout).toContain("Create the Slack app from this manifest:")
				expect(again.stdout).toContain(`"request_url":"${ORIGIN}/v1/incoming/${id}"`)
				expect(again.stdout).toContain(`Finished Slack channel ${id}`)
				expect(fake.calls("POST", /^\/v1\/inbound_channels$/u)).toHaveLength(1)
				expect(fake.calls("POST", new RegExp(`^/v1/inbound_channels/${id}$`, "u"))).toHaveLength(1)
			}),
		),
	)
})

describe("checkfu channels finish", () => {
	const pendingChannel = (
		cli: Effect.Success<ReturnType<typeof setUp>>["cli"],
		fake: ReturnType<typeof fakeChannels>,
	) =>
		Effect.gen(function* () {
			const created = yield* cli.run(["channels", "add", "slack"], {
				interceptFetch: fake.intercept,
			})
			expect(created.exitCode, created.stderr).toBe(0)
			return (JSON.parse(created.stdout) as { channel: { id: string } }).channel.id
		})

	it.live("finishes a pending channel from environment variables, and only once", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels()
				const id = yield* pendingChannel(cli, fake)
				const options = {
					env: env({ SLACK_BOT_TOKEN: TOKEN, SLACK_SIGNING_SECRET: SIGNING_SECRET }),
					interceptFetch: fake.intercept,
				}
				const args = [
					"channels",
					"finish",
					id,
					"--token-env",
					"SLACK_BOT_TOKEN",
					"--signing-secret-env",
					"SLACK_SIGNING_SECRET",
				]
				const result = yield* cli.run([...args, "--application-id", "A0123"], options)
				expect(result.exitCode, result.stderr).toBe(0)
				expectNoSecrets(result)
				expect(JSON.parse(result.stdout)).toMatchObject({
					id,
					application_id: "A0123",
					registration: { status: "manual" },
				})
				expect(result.stderr).toContain(`Finished Slack channel ${id}`)
				expect(result.stderr).toContain(
					"If you created the Slack app from the manifest, nothing is left at Slack. Otherwise do these steps there:\n  1. Open the app's Event",
				)
				expect(result.stderr).not.toContain("Still to do")
				expect(result.stderr).toContain(`channels add slack --agent `)
				const [finished] = fake.calls("POST", new RegExp(`^/v1/inbound_channels/${id}$`, "u"))
				expect(JSON.parse(finished?.body ?? "{}")).toMatchObject({
					signing_secret: SIGNING_SECRET,
					application_id: "A0123",
				})

				const twice = yield* cli.run(args, options)
				expect(twice.exitCode).toBe(CONFLICT_EXIT_CODE)
				expect(twice.stderr).toContain(`Channel ${id} is not pending (registration: manual).`)
				expect(twice.stderr).toContain(`inbound-channels revoke --channel-id ${id}\``)
				expect(fake.calls("POST", /catalog_credentials$/u)).toHaveLength(1)
			}),
		),
	)

	it.live("names both flags without a terminal and keeps the channel pending on a refusal", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels({
					refuseFinish:
						"Choose a bot credential in this workspace that answers for the installation.",
				})
				const id = yield* pendingChannel(cli, fake)
				const bare = yield* cli.run(["channels", "finish", id], {
					interceptFetch: fake.intercept,
				})
				expect(bare.exitCode).toBe(USAGE_EXIT_CODE)
				expect(bare.stderr).toContain("Pass --token-env NAME and --signing-secret-env NAME")

				const refused = yield* cli.run(
					[
						"channels",
						"finish",
						id,
						"--token-env",
						"SLACK_BOT_TOKEN",
						"--signing-secret-env",
						"SLACK_SIGNING_SECRET",
					],
					{
						env: env({ SLACK_BOT_TOKEN: TOKEN, SLACK_SIGNING_SECRET: SIGNING_SECRET }),
						interceptFetch: fake.intercept,
					},
				)
				expect(refused.exitCode).toBe(1)
				expectNoSecrets(refused)
				expect(refused.stderr).toContain("answers for the installation")
				expect(refused.stderr).toContain("The channel still waits for its Slack app.")
				const stored = fake.calls("POST", /catalog_credentials$/u)[0]
				expect(stored).toBeDefined()
				expect(refused.stderr).toContain(`--vault ${stored?.path.split("/")[3]}`)
				expect(fake.calls("DELETE", /\/credentials\/[^/]+$/u)).toHaveLength(1)
			}),
		),
	)
})
