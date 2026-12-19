import { describe, expect, it } from "@effect/vitest"
import { getCurrentTools } from "@earendil-works/pi-ai"
import type { TranscriptContext } from "@earendil-works/pi-ai"
import * as Effect from "effect/Effect"
import {
	MAX_INLINE_IMAGE_BYTES,
	WORKSPACE_TOOL_OPTIONS,
	asLiteral,
	grepPatternRefusal,
	boundWorkspaceResult,
	oversizedWorkspaceText,
	savedWorkspaceResult,
	workspaceExtension,
	workspaceOutputLimits,
	workspaceToolDeclarations,
} from "../src/Workspace/WorkspaceTools.ts"
import type { WorkspaceToolResult } from "../src/Workspace/WorkspaceTools.ts"
import {
	extractSystemText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "./helpers/ApiHarness.ts"
import {
	createPiTestRegistry,
	createInMemoryPiDurableBackend,
	runPiDurableTurn,
} from "@checkfu/pi/testing/pi"

const unused = () => Promise.reject(new Error("not used by read"))

const oneFile = (path: string, bytes: Uint8Array) => ({
	stat: (at: string) =>
		at === path
			? Promise.resolve({
					size: bytes.byteLength,
					mtime: 0,
					mode: 0o644,
					isFile: true,
					isDirectory: false,
				})
			: Promise.reject(new Error(`ENOENT: ${at}`)),
	readFile: (_at: string, options?: { byteOffset?: number; byteLength?: number }) => {
		const start = options?.byteOffset ?? 0
		const end = options?.byteLength === undefined ? undefined : start + options.byteLength
		return Promise.resolve(new Blob([bytes.slice(start, end)]).stream())
	},
	writeFile: unused,
	mkdir: unused,
	rm: unused,
	find: unused,
	grep: unused,
	readdir: unused,
})

const textOf = (result: WorkspaceToolResult) =>
	result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")

describe("workspace tool output", () => {
	it.each([false, true])(
		"matches the Pi workspace prompt to its tool inventory with repliesOnly=%s",
		async (repliesOnly) => {
			const registry = createPiTestRegistry()
			registry.install(
				workspaceExtension(await workspaceToolDeclarations(), () =>
					Promise.reject(new Error("No tool call expected")),
				),
			)
			const seen: Array<{ readonly system: string; readonly tools: ReadonlyArray<string> }> = []
			const backend = await createInMemoryPiDurableBackend(
				makeScriptedPiModels(async (model, context) => {
					seen.push({
						system: extractSystemText(context),
						tools: getCurrentTools(context.messages).map(({ name }) => name),
					})
					return makeAssistantReply(model, null, "Finished.", 1, 1)
				}),
				1,
				registry,
			)
			try {
				const system = "Explain the purpose of the bash tool if asked."
				const outcome = await Effect.runPromise(
					runPiDurableTurn(backend, {
						operationId: "turn:1",
						unpublishedOperationIds: [],
						turn: 1,
						provider: "openai",
						modelId: "gpt-4o-mini",
						system,
						text: "Summarize the request.",
						...(repliesOnly ? { repliesOnly: true } : {}),
					}),
				)
				expect(outcome).toMatchObject({ ok: true, reply: { text: "Finished." } })
				expect(seen).toHaveLength(1)
				const prompt = seen[0]
				expect(prompt?.system).toContain(system)
				if (repliesOnly) {
					expect(prompt?.tools).toEqual([])
					expect(prompt?.system).not.toContain("<workspace>")
				} else {
					expect(prompt?.tools).toContain("bash")
					expect(prompt?.system).toContain("Use the read, ls, find, grep")
				}
			} finally {
				await backend.close()
			}
		},
	)

	it("returns a page of a large file through Pi with the offsets of the next page", async () => {
		const line = `${'"\\\u0001\u0002'.repeat(24)}\n`
		const bytes = new TextEncoder().encode(line.repeat(4000))
		const { createPiTools } = await import("@cloudflare/computer/tools/pi-ai")
		const { execute } = createPiTools({
			...WORKSPACE_TOOL_OPTIONS,
			workspace: { fs: oneFile("/workspace/big.txt", bytes) },
		})
		const registry = createPiTestRegistry()
		registry.install(
			workspaceExtension(await workspaceToolDeclarations(), async (call) => {
				const { content, isError } = await execute(call, {})
				return boundWorkspaceResult(call.name, { content, isError })
			}),
		)
		const contexts: Array<TranscriptContext> = []
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels((model, context) => {
				contexts.push(context)
				if (contexts.length === 1) {
					return Promise.resolve({
						...makeAssistantReply(model, null, "", 3, 2),
						content: [
							{
								type: "toolCall",
								id: "call-1",
								name: "read",
								arguments: { path: "/workspace/big.txt" },
							},
						],
						stopReason: "toolUse",
					})
				}
				return Promise.resolve(makeAssistantReply(model, null, "read it", 3, 2))
			}),
			1,
			registry,
		)
		try {
			const outcome = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Read the file.",
				}),
			)
			expect(outcome).toMatchObject({ ok: true, reply: { text: "read it" } })
			const result = contexts[1]?.messages.find((message) => message.role === "toolResult")
			const text =
				result?.role === "toolResult"
					? result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
					: ""
			const page = JSON.parse(text) as {
				readonly content: string
				readonly truncated: boolean
				readonly nextOffset?: number
			}
			expect(page.truncated).toBe(true)
			expect(page.nextOffset).toBeGreaterThan(1)
			expect(page.content.length).toBeGreaterThan(0)
		} finally {
			await backend.close()
		}
	})

	it("refuses in the workspace a result over its tool's limits, saying how to ask for less", () => {
		const { maxBytes, maxLines } = workspaceOutputLimits("grep")
		const fits: WorkspaceToolResult = {
			content: [{ type: "text", text: "a".repeat(maxBytes) }],
			isError: false,
		}
		expect(boundWorkspaceResult("grep", fits)).toBe(fits)

		const long = boundWorkspaceResult("grep", {
			content: [{ type: "text", text: "a".repeat(maxBytes + 1) }],
			isError: false,
		})
		expect(long.isError).toBe(true)
		expect(textOf(long)).toContain("Ask for less")

		const many = boundWorkspaceResult("find", {
			content: [{ type: "text", text: "a\n".repeat(maxLines) }],
			isError: false,
		})
		expect(many.isError).toBe(true)
	})

	it("saves a read-only result over its limits whole and answers with its path and first lines, but never a failure", () => {
		const { maxBytes } = workspaceOutputLimits("grep")
		const matches = Array.from({ length: 5000 }, (_, index) => `src/f${index}.ts:1:needle ${index}`)
		const whole = matches.join("\n")
		expect(whole.length).toBeGreaterThan(maxBytes)
		const result: WorkspaceToolResult = { content: [{ type: "text", text: whole }], isError: false }
		expect(oversizedWorkspaceText("grep", result)).toBe(whole)
		expect(oversizedWorkspaceText("grep", { ...result, isError: true })).toBeUndefined()
		expect(oversizedWorkspaceText("write", result)).toBeUndefined()
		expect(
			oversizedWorkspaceText("grep", { content: [{ type: "text", text: "one" }], isError: false }),
		).toBeUndefined()

		const saved = savedWorkspaceResult(
			"grep",
			whole,
			"/workspace/.checkfu/tool-results/1/3/grep.txt",
		)
		const [first, second, third, ...preview] = textOf(saved).split("\n")
		expect(saved.isError).toBe(false)
		expect(first).toContain("saved at /workspace/.checkfu/tool-results/1/3/grep.txt")
		expect(second).toMatch(/^Or ask for less/u)
		expect(third).toBe("It begins:")
		expect(preview).toEqual(matches.slice(0, 40))

		const oneLine = JSON.stringify({ matches })
		const [, , , begins] = textOf(savedWorkspaceResult("grep", oneLine, "/p")).split("\n")
		expect(begins).toBe(oneLine.slice(0, 4000))
	})

	it("tells Pi the same limits the workspace keeps to", async () => {
		const { tools } = workspaceExtension(await workspaceToolDeclarations(), () =>
			Promise.reject(new Error("not called")),
		)
		for (const tool of tools ?? []) {
			expect([tool.name, tool.outputLimits]).toEqual([tool.name, workspaceOutputLimits(tool.name)])
		}
	})

	it("tells Pi where Bash keeps working files and saves deliverables", async () => {
		const { tools } = workspaceExtension(await workspaceToolDeclarations(), () =>
			Promise.reject(new Error("not called")),
		)
		const bash = tools?.find(({ name }) => name === "bash")
		expect(bash?.description).toMatch(/\/workspace\b[^.]*working files/u)
		expect(bash?.description).toMatch(
			/deliverables[^.]*\/mnt\/session\/outputs\b[^.]*save them for the user/u,
		)
		expect(bash?.description).toContain(
			"mounted /mnt/skills, /mnt/artifacts, /mnt/session/uploads, and /mnt/memory paths",
		)
		expect(bash?.description).toContain(
			"Use copy_file when you want a writable copy of a read-only mounted File",
		)
		const copy = tools?.find(({ name }) => name === "copy_file")
		expect(copy?.parameters).toMatchObject({ required: ["source", "path"] })
		expect(copy?.description).toContain("leaves the original unchanged")
	})

	it("leaves a change that succeeded a success, for Pi to shorten, and caps an edit's diff to fit", () => {
		const big = "x".repeat(200_000)
		for (const tool of ["edit", "write", "delete"]) {
			const changed = { content: [{ type: "text" as const, text: big }], isError: false }
			expect([tool, boundWorkspaceResult(tool, changed)]).toEqual([tool, changed])
		}
		const { maxDiffBytes } = WORKSPACE_TOOL_OPTIONS.edit
		expect(4 * maxDiffBytes + 1024).toBeLessThanOrEqual(workspaceOutputLimits("edit").maxBytes)
	})

	it("cuts a line too long to read, and reads on past it", async () => {
		const line = `${'{"k":"välue"},'.repeat(12_000)}`
		const fs = oneFile(
			"/workspace/data.min.json",
			new TextEncoder().encode(`short first line\n${line}\nlast\n`),
		)
		const { createPiTools } = await import("@cloudflare/computer/tools/pi-ai")
		const { execute } = createPiTools({ ...WORKSPACE_TOOL_OPTIONS, workspace: { fs } })
		const result = await execute(
			{ id: "call", name: "read", arguments: { path: "/workspace/data.min.json" } },
			{},
		)
		const [first, cut, last] = textOf(result).split("\n")
		expect([result.isError, first, last]).toEqual([false, "short first line", "last"])
		expect(line.startsWith((cut ?? "").slice(0, 2000))).toBe(true)
		expect((cut ?? "").length).toBeLessThan(2100)
	})

	it("refuses an image too large to show, rather than reading its bytes as text", async () => {
		const png = new Uint8Array(MAX_INLINE_IMAGE_BYTES + 1)
		png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
		const fs = oneFile("/workspace/big.png", png)
		const { createPiTools } = await import("@cloudflare/computer/tools/pi-ai")
		const { execute } = createPiTools({ ...WORKSPACE_TOOL_OPTIONS, workspace: { fs } })
		const result = await execute(
			{ id: "call", name: "read", arguments: { path: "/workspace/big.png" } },
			{},
		)
		expect(result.isError).toBe(true)
		expect(textOf(result)).toContain("inline model output limit")
	})

	it("refuses a regular expression that can run away before the workspace sees it, and leaves other tools' calls alone", () => {
		const grep = {
			id: "g",
			name: "grep",
			arguments: { query: "(a+)+$", regex: true, path: "/workspace" },
		}
		expect(grepPatternRefusal(grep)).toContain("repeats a group that holds a repeat or a choice")
		const read = { id: "r", name: "read", arguments: { path: "/workspace/a", regex: true } }
		expect(asLiteral(read)).toBe(read)
	})
})
