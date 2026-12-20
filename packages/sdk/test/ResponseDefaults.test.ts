import { describe, expect, it } from "@effect/vitest"
import { Checkfu } from "../src/Checkfu.ts"
import {
	RESPONSE_DEFAULTS,
	SESSION_STREAM_EVENT_DEFAULTS,
} from "../src/generated/ResponseDefaults.ts"
import { isJsonObject } from "../src/JsonParse.ts"
import type { JsonValue } from "../src/JsonParse.ts"
import { applyDefaults } from "../src/ResponseDefaults.ts"

const agent = {
	type: "agent",
	id: "agent_051db1a0c9a5b35c44e8b802740a466d59c3e2d50f987f96a91324e01c3ea21c",
	name: "Reviewer",
}

describe("response defaults", () => {
	it("fills the fields an older server leaves out of results and pages", async () => {
		const client = new Checkfu({
			apiKey: "ck_test",
			baseURL: "http://localhost:1337",
			fetch: async (input) =>
				Response.json(
					new URL(String(input)).pathname === "/v1/agents"
						? { data: [agent], next_page: null }
						: agent,
				),
		})
		try {
			expect(await client.agents.retrieve(agent.id)).toMatchObject({ skills: [], subagents: null })
			const listed = await client.agents.list()
			expect(listed.data).toEqual([{ ...agent, skills: [], subagents: null, draft: null }])
		} finally {
			await client.close()
		}
	})

	it("keeps values the server sent and gives every response its own copy of a default", () => {
		const plan = RESPONSE_DEFAULTS["agents.retrieve"]
		expect(applyDefaults(plan, { skills: ["review"] })).toEqual({
			skills: ["review"],
			subagents: null,
			draft: null,
		})
		const first = applyDefaults(plan, {})
		const second = applyDefaults(plan, {})
		expect(first).toEqual({ skills: [], subagents: null, draft: null })
		expect(first).not.toBe(second)
		const skillsOf = (value: JsonValue | undefined) =>
			isJsonObject(value) ? value["skills"] : undefined
		expect(skillsOf(first)).toEqual([])
		expect(skillsOf(first)).not.toBe(skillsOf(second))
	})

	it("fills session events by their type and leaves other values alone", () => {
		expect(
			applyDefaults(SESSION_STREAM_EVENT_DEFAULTS, { type: "session.status_idle", seq: 1 }),
		).toMatchObject({ stop_details: null })
		expect(applyDefaults(SESSION_STREAM_EVENT_DEFAULTS, { type: "constructor" })).toEqual({
			type: "constructor",
		})
		expect(applyDefaults(SESSION_STREAM_EVENT_DEFAULTS, null)).toBeNull()
	})
})
