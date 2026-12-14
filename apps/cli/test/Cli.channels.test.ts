import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import type * as Terminal from "effect/Terminal"
import { ACTION_REQUIRED_EXIT_CODE, USAGE_EXIT_CODE } from "../src/Errors.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunOptions, CliRunResult } from "./helpers/CliHarness.ts"

const TOKEN = "123456:telegram-fixture-token-do-not-print"
const SIGNING_SECRET = "slack-signing-secret-do-not-print"
const ORIGIN = "https://checkfu.example.com"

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
	readonly bot_user_id: string
	readonly path: string
	readonly receiver_url: string
	readonly registration: { readonly status: string }
	readonly setup: {
		readonly steps: ReadonlyArray<string>
		readonly values: Readonly<Record<string, string>>
	}
}

interface FakeChannelsOptions {
	readonly refuseToken?: string
	readonly refuseCreate?: string
	readonly conversationAfterPolls?: number
}

const errorEnvelope = (message: string) =>
	Response.json(
		{
			type: "error",
			error: { type: "invalid_request_error", message },
			request_id: "req_channels_fixture",
		},
		{ status: 400 },
	)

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
			if (options.refuseToken !== undefined) {
				return errorEnvelope(options.refuseToken)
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
			const input = JSON.parse(body ?? "{}") as ChannelTarget
			const target: ChannelTarget = {
				type: input.type,
				agent_id: input.agent_id,
				environment_id: input.environment_id,
				...(input.application_id === undefined ? {} : { application_id: input.application_id }),
			}
			const id = `inc_${String(channels.length + 1).padStart(24, "0")}`
			const path = `/v1/incoming/${id}`
			const manual = input.type !== "telegram"
			const channel: FakeChannel = {
				...target,
				id,
				bot_user_id: "B0123",
				path,
				receiver_url: `${ORIGIN}${path}`,
				registration: { status: manual ? "manual" : "registered" },
				setup: manual
					? {
							steps: [
								"Open the app's Event Subscriptions page.",
								`Paste ${ORIGIN}${path} as the Request URL.`,
							],
							values: { receiver_url: `${ORIGIN}${path}` },
						}
					: { steps: [], values: {} },
			}
			channels.push(channel)
			return Response.json(channel, { status: 201 })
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
					["channels", "add", "slack", "--agent", "Support", "--environment", "Cloud"],
					options,
				)
				expect(slack.exitCode).toBe(USAGE_EXIT_CODE)
				expect(slack.stderr).toContain("Pass --application-id")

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

	it.live("asks Slack's app ID and signing secret and prints the vendor steps left", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { cli } = yield* setUp(["Support"])
				const fake = fakeChannels()
				const result = yield* cli.run(["channels", "add", "slack", "--no-wait"], {
					stdinIsTerminal: true,
					stdoutIsTerminal: true,
					interceptFetch: fake.intercept,
					terminalInputs: [...typed("A0123456789"), ...typed(SIGNING_SECRET), ...typed(TOKEN)],
				})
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
				const fake = fakeChannels({ refuseToken: "Telegram did not accept the token (HTTP 401)." })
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
				expect(fake.polls).toBeGreaterThanOrEqual(1)
			}),
		),
	)
})
