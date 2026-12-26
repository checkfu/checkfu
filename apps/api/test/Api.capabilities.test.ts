import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	TEST_API_KEY,
} from "./helpers/ApiHarness.ts"

const read = async (env: Readonly<Record<string, string>>, headers = {}) => {
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{ env: { CHECKFU_API_KEY: TEST_API_KEY, ...env } },
	)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const response = yield* sendRequest(fetch, {
					method: "GET",
					path: "/v1/capabilities",
					headers,
				})
				return { status: response.status, body: yield* Effect.promise(() => response.json()) }
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

it("says what a deployment can do, leaving out what it has switched off", async () => {
	const plain = await read({}, AUTH_HEADERS)
	expect(plain).toMatchObject({
		status: 200,
		body: { type: "capabilities", revision: null, limits: { message_text_length: 16_384 } },
	})
	const { capabilities } = plain.body as { capabilities: ReadonlyArray<string> }
	expect(capabilities).toContain("session_runtime")
	expect(capabilities).not.toContain("browser")
	expect(capabilities).toEqual(
		expect.arrayContaining([
			"artifact_write_mount",
			"batch_runs",
			"deferred_tools",
			"input_steering",
			"repeating_messages",
			"run_budget",
			"session_agent_version",
			"session_commands",
			"session_settled",
			"workspace_models",
		]),
	)
	expect(capabilities.filter((name) => name.startsWith("channel"))).toEqual([])

	const revision = "a".repeat(40)
	const full = await read(
		{
			CHECKFU_BROWSER_ENABLED: "true",
			CHECKFU_DEPLOY_SOURCE_REVISION: revision,
			CHECKFU_INBOUND_REGISTRATION_ORIGIN: "https://api.example.com",
		},
		AUTH_HEADERS,
	)
	expect(full.body).toMatchObject({
		revision,
		capabilities: [
			...capabilities,
			"browser",
			"channel_agent_updates",
			"channel_files",
			"channel_pairing",
			"channels",
			"mcp_events",
		].toSorted(),
	})
})

it("asks for a key", async () => {
	expect((await read({})).status).toBe(401)
})
