import { SUBAGENT_SESSION_TOOLS } from "@checkfu/pi/session-protocol"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { SubagentRequest } from "../src/Session/SessionSubagents.ts"
import {
	SUBAGENT_SESSION_TOOL_DECLARATIONS,
	subagentRequestOf,
} from "../src/Workspace/SubagentTools.ts"

const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(SubagentRequest))

describe("subagent session tools", () => {
	it("declares each tool with an object of parameters", () => {
		expect(SUBAGENT_SESSION_TOOL_DECLARATIONS.map(({ name }) => name)).toEqual([
			...SUBAGENT_SESSION_TOOLS,
		])
		for (const tool of SUBAGENT_SESSION_TOOL_DECLARATIONS) {
			expect(tool.parameters.type).toBe("object")
		}
	})

	it("turns each call into the request the API reads, and refuses arguments that do not fit", () => {
		const calls = [
			["subagent_start", { task: "Count the files." }],
			["subagent_read", { subagent_id: "sesn_1", after_seq: 4 }],
			["subagent_message", { subagent_id: "sesn_1", text: "Also the folders." }],
			["subagent_wait", { subagent_ids: ["sesn_1", "sesn_2"], timeout_seconds: 30 }],
			["subagent_stop", { subagent_id: "sesn_1" }],
			["subagent_list", {}],
		] as const
		for (const [name, args] of calls) {
			const body = subagentRequestOf(name, args)
			expect(Option.getOrUndefined(decodeRequest(body))).toEqual({
				op: name.slice("subagent_".length),
				...args,
			})
		}
		expect(subagentRequestOf("subagent_wait", { subagent_ids: [] })).toBeUndefined()
		expect(subagentRequestOf("subagent_wait", { subagent_ids: ["a"], timeout_seconds: 601 })).toBe(
			undefined,
		)
		expect(subagentRequestOf("bash", { command: "ls" })).toBeUndefined()
	})
})
