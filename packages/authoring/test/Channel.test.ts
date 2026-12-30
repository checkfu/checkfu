import { describe, expect, it } from "@effect/vitest"
import { CredentialId, VaultId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { parseChannelDefinition } from "../src/Channel.ts"
import { parseProjectDocument } from "../src/Document.ts"
import { formatProjectLockfile, ProjectLockfile } from "../src/Lockfile.ts"

const parse = (text: string) => parseChannelDefinition(parseProjectDocument(text, "mapping").body)
const decodeLock = Schema.decodeUnknownSync(ProjectLockfile)

const channelEntry = {
	kind: "channel",
	id: `inc_${"a".repeat(24)}`,
	hash: "0".repeat(64),
	credential: {
		vault_id: VaultId.make("vlt_channels"),
		credential_id: CredentialId.make("vcrd_bot"),
	},
	token_env: "TELEGRAM_BOT_TOKEN",
} as const

describe("channel files", () => {
	it("reads a channel with its agent, environment, senders and secret variables", () => {
		expect(
			parse(
				[
					"type: channel",
					"channel: slack",
					"agent: ../agents/support.md",
					"environment: env_cloud",
					"application_id: A0123456789",
					"senders:",
					"  type: listed",
					"  ids: [U012ABCDEF]",
					"token_env: SLACK_BOT_TOKEN",
					"signing_secret_env: SLACK_SIGNING_SECRET",
				].join("\n"),
			),
		).toEqual({
			channel: "slack",
			agent: "../agents/support.md",
			environment: "env_cloud",
			application_id: "A0123456789",
			senders: { type: "listed", ids: ["U012ABCDEF"] },
			token_env: "SLACK_BOT_TOKEN",
			signing_secret_env: "SLACK_SIGNING_SECRET",
		})
	})

	it("asks for the agent when the file names none", () => {
		expect(() => parse("channel: telegram\ntoken_env: TELEGRAM_BOT_TOKEN\n")).toThrow(
			/Name the agent that answers on the channel with agent:/u,
		)
	})

	it.each([
		["token", "token_env"],
		["bot_token", "token_env"],
		["signing_secret", "signing_secret_env"],
		["verification_token", "verification_token_env"],
	])("refuses %s written in the file and names %s", (field, source) => {
		const secret = "123456:written-in-the-file"
		const run = () =>
			parse(`channel: telegram\nagent: ../agents/support.md\n${field}: "${secret}"\n`)
		expect(run).toThrow(new RegExp(`name that variable with ${source}\\.`, "u"))
		expect(run).not.toThrow(secret)
	})

	it("asks for the token's variable", () => {
		expect(() => parse("channel: telegram\nagent: ../agents/support.md\n")).toThrow(
			/token_env: TELEGRAM_BOT_TOKEN/u,
		)
	})

	it("refuses a channel ID that cannot be a catalog channel", () => {
		expect(() =>
			parse("channel: Telegram Bot\nagent: ../agents/support.md\ntoken_env: TOKEN\n"),
		).toThrow(/channel/u)
	})

	it("refuses an environment variable name that is not one", () => {
		expect(() =>
			parse("channel: telegram\nagent: ../agents/support.md\ntoken_env: $TOKEN\n"),
		).toThrow(
			/Expected the name of an environment variable, such as TELEGRAM_BOT_TOKEN[\s\S]*token_env/u,
		)
	})
})

describe("project locks with channels", () => {
	it("protects pending channels before a settled channel exists", () => {
		const pending = {
			kind: "channel",
			key: "request",
			credential_key: "credential",
			hash: channelEntry.hash,
			agent_id: "agent_example",
			environment_id: "env_example",
		}
		const state = {
			version: 2,
			base_url: "https://api.example",
			resources: {},
			pending_creates: { "./channels/support.yaml": pending },
		}
		for (const lock of [state, { ...state, version: 3, workspace_id: "ws_one" }]) {
			expect(decodeLock(formatProjectLockfile(decodeLock(JSON.stringify(lock))))).toEqual(lock)
		}
		expect(() => decodeLock(JSON.stringify({ ...state, version: 1 }))).toThrow(/version 1/u)
		expect(() =>
			decodeLock(
				JSON.stringify({
					...state,
					pending_creates: {
						...state.pending_creates,
						"./channels/copy.yaml": { ...pending, key: "another" },
					},
				}),
			),
		).toThrow(/credential create request/u)
	})
	it("writes version 2 only when the lock records a channel", () => {
		const resources = { "./channels/support.yaml": channelEntry }
		const text = formatProjectLockfile({ version: 1, base_url: "https://api.example", resources })
		expect(JSON.parse(text)).toMatchObject({ version: 2 })
		expect(decodeLock(text).resources).toEqual(resources)
		expect(
			JSON.parse(
				formatProjectLockfile({ version: 2, base_url: "https://api.example", resources: {} }),
			),
		).toMatchObject({ version: 1 })
	})

	it("requires version 3 and the workspace ID together, including after the last channel is removed", () => {
		const state = {
			version: 3,
			base_url: "https://api.example",
			workspace_id: "ws_one",
			resources: { "./channels/support.yaml": channelEntry },
		}
		const decoded = decodeLock(JSON.stringify(state))
		expect(decoded).toEqual(state)
		expect(decodeLock(formatProjectLockfile({ ...decoded, resources: {} }))).toEqual({
			...state,
			resources: {},
		})
		expect(() => decodeLock(JSON.stringify({ ...state, version: 2 }))).toThrow(/workspace/u)
		expect(() => decodeLock(JSON.stringify({ ...state, workspace_id: undefined }))).toThrow(
			/workspace/u,
		)
	})

	it("refuses a version 1 lock that records a channel", () => {
		expect(() =>
			decodeLock(
				JSON.stringify({
					version: 1,
					base_url: "https://api.example",
					resources: { "./channels/support.yaml": channelEntry },
				}),
			),
		).toThrow(/version 1 project lock cannot record channels/u)
	})
})
