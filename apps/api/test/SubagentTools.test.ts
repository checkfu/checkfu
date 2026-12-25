import { SUBAGENT_SESSION_TOOLS } from "@checkfu/pi/session-protocol"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { SubagentRequest } from "../src/Session/SessionSubagents.ts"
import { diffSubagent, mergeSubagent } from "../src/Workspace/SubagentFiles.ts"
import {
	SUBAGENT_SESSION_TOOL_DECLARATIONS,
	runSubagentTool,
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
			["subagent_diff", { subagent_id: "sesn_1" }],
			["subagent_merge", { subagent_id: "sesn_1" }],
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

	it("tells the model which files a merge changed, which it left, and how to undo it", async () => {
		const subagent = { id: "sesn_1", refName: "refs/heads/subagent/sesn_1", note: "" }
		const bounds = async () => ({ base: "commit_start", head: "commit_child" })
		const answer = await runSubagentTool(
			"subagent_merge",
			{ subagent_id: "sesn_1" },
			async () => ({
				text: "",
				is_error: false,
				workspace: { subagent_id: subagent.id, ref_name: subagent.refName },
			}),
			async (asked) => {
				expect(asked).toEqual(subagent)
				return mergeSubagent(asked, {
					bounds,
					merge: async () => ({
						commit: {
							commitId: "commit_merge",
							parentId: "commit_before",
							treeId: "tree",
							author: "merge",
							message: "merge",
							metadataJson: "{}",
							createdAt: 1,
						},
						changed: ["workspace/new.txt"],
						conflicts: [
							{
								path: "workspace/a.txt",
								reason: "changed_apart",
								incoming: "workspace/a.txt.sesn_1",
							},
							{ path: "workspace/logo.png", reason: "not_text" },
						],
					}),
				})
			},
		)
		expect(answer.isError).toBe(false)
		const [block] = answer.content
		expect(block?.type === "text" ? block.text.split("\n") : []).toEqual([
			"Merged subagent sesn_1 into your workspace as commit commit_merge: 1 file changed.",
			"/workspace/new.txt",
			"2 conflicts to settle:",
			"/workspace/a.txt: you both changed the same lines. Your version stays. The subagent's version is in /workspace/a.txt.sesn_1.",
			"/workspace/logo.png: you both changed it, and it is not text or is too large to merge. Your version stays.",
			"A later merge does not offer a version that was not written again. Ask the subagent to save it under another name, then merge.",
			"To undo the merge, call workspace_restore with commit_id commit_before.",
			"The machine was put to sleep, so running processes stopped; the next command starts it again.",
		])
		expect(await mergeSubagent(subagent, { bounds, merge: async () => "busy" })).toMatchObject({
			isError: true,
		})
		expect(
			JSON.stringify(await mergeSubagent(subagent, { bounds, merge: async () => "no_commits" })),
		).toContain("has no workspace agent")
		const unchanged = await diffSubagent(subagent, {
			bounds: async () => ({ base: "commit_start", head: "commit_start" }),
			diff: () => Promise.reject(new Error("nothing to compare")),
			limits: { maxBytes: 1000, maxLines: 10 },
		})
		expect(JSON.stringify(unchanged.content)).toContain("no changes that you do not have")
	})
})
