import * as Effect from "effect/Effect"
import type { JsonSchema } from "effect/JsonSchema"
import * as Predicate from "effect/Predicate"
import { describe, expect, it } from "vitest"
import type { Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { WRITE_FILE } from "../src/Sandbox/WriteFile.ts"
import { makeSandboxMount } from "../src/Workspace/SandboxMount.ts"
import {
	commandThenMemory,
	ARTIFACT_TOOL,
	BASH_TOOL,
	MAX_BASH_SECONDS,
	WORKSPACE_TOOL_OPTIONS,
	workspaceToolDeclarations,
} from "../src/Workspace/WorkspaceTools.ts"

describe("workspace tool parameters", () => {
	it("advertises the same argument names and bounds that the tools decode", () => {
		const nonempty = { type: "string", minLength: 1 }
		const artifactName = { ...nonempty, maxLength: 256 }
		const nullable = (schema: JsonSchema) => ({ anyOf: [schema, { type: "null" }] })
		expect(BASH_TOOL.parameters).toEqual({
			type: "object",
			properties: {
				command: nonempty,
				cwd: nonempty,
				timeout: { type: "integer", minimum: 1, maximum: MAX_BASH_SECONDS },
			},
			required: ["command"],
			additionalProperties: false,
		})
		expect(ARTIFACT_TOOL.parameters).toEqual({
			type: "object",
			properties: {
				name: nullable(artifactName),
				directory: nonempty,
				made_from: nullable({ type: "string" }),
				save_to: nullable({ type: "string" }),
				remove: nullable({ type: "array", items: { type: "string" } }),
			},
			required: ["directory"],
			additionalProperties: false,
		})
	})

	it("marks only read-only workspace tools as parallel-safe", async () => {
		const tools = await workspaceToolDeclarations()
		const parallelNames = tools
			.filter((tool) => tool.parallel === true)
			.map((tool) => tool.name)
			.toSorted()
		expect(parallelNames).toEqual([
			"find",
			"grep",
			"ls",
			"read",
			"workspace_diff",
			"workspace_history",
		])
	})
})

const chunkSize = 1024 * 1024
const draftPath = "/workspace/draft.txt"
const beforeEdit = "before\n"
const afterEdit = "after!\n"
const original = Buffer.from(beforeEdit + "x".repeat(chunkSize - beforeEdit.length) + "old!!")
const replacement = Buffer.from("y".repeat(chunkSize) + "fresh")

it.each(["stable", "replaced", "removed", "truncated", "rewritten"] as const)(
	"keeps a machine-backed edit safe when the file is %s between chunks",
	async (change) => {
		let current: Buffer | null = original
		let stamp = "1:2:1048581:42000000000:42000000000"
		const reads: Array<{ offset: number; length: number }> = []
		const writes: Array<Uint8Array> = []
		const secondRead = Promise.withResolvers<void>()
		const resume = Promise.withResolvers<void>()
		const sandbox: Sandbox = {
			incarnation: "edit-fixture",
			readFile: () => Effect.die(new Error("Expected the bounded read command")),
			readTextFile: () => Effect.die(new Error("Expected the bounded read command")),
			exec: (command, options) =>
				Effect.promise(async () => {
					if (typeof command === "string") {
						throw new Error("Expected a command argument list")
					}
					if (command[2] === WRITE_FILE) {
						expect(command[4]).toBe(draftPath)
						expect(options?.stdin).toBeInstanceOf(Uint8Array)
						current = Buffer.from(options?.stdin ?? "")
						writes.push(current)
						return { exitCode: 0, stdout: "", stderr: "" }
					}
					if (command.length === 7) {
						const offset = Number(command.at(-2))
						const length = Number(command.at(-1))
						reads.push({ offset, length })
						if (offset !== 0) {
							secondRead.resolve()
							await resume.promise
						}
						return current === null
							? { exitCode: 44, stdout: "", stderr: "" }
							: {
									exitCode: 0,
									stdout: current.subarray(offset, offset + length).toString("base64"),
									stderr: `81a0 ${current.byteLength} 42 ${stamp}`,
								}
					}
					return { exitCode: 0, stdout: `81a0 ${original.byteLength} 42`, stderr: "" }
				}),
			writeFile: () => Effect.die(new Error("Expected the write to run as a command")),
		}
		const mount = makeSandboxMount("/workspace", (call) => Effect.runPromise(call(sandbox)))
		const relative = (path: string) => path.slice("/workspace/".length)
		const unused = () => Promise.reject(new Error("Unexpected filesystem operation"))
		const { createPiTools } = await import("@cloudflare/computer/tools/pi-ai")
		const { execute } = createPiTools({
			...WORKSPACE_TOOL_OPTIONS,
			workspace: {
				fs: {
					stat: async (path) => {
						const stat = await mount.stat(relative(path))
						if (stat === null) {
							throw new Error("File not found")
						}
						return { ...stat, isFile: stat.type === "file", isDirectory: stat.type === "dir" }
					},
					readFile: async (path) => {
						const result = await mount.readFile(relative(path))
						if (result === null) {
							throw new Error("File not found")
						}
						return result.body
					},
					writeFile: async (path, content, options) => {
						if (!Predicate.isUint8Array(content)) {
							throw new Error("Expected the edited file bytes")
						}
						const body = new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(content)
								controller.close()
							},
						})
						await mount.writeFile?.(relative(path), body, options ?? {})
					},
					mkdir: async () => {},
					find: unused,
					grep: unused,
					rm: unused,
					readdir: unused,
				},
			},
		})
		const pending = execute(
			{
				id: "edit",
				name: "edit",
				arguments: { path: draftPath, edits: [{ oldText: beforeEdit, newText: afterEdit }] },
			},
			{},
		)
		const reached = await Promise.race([
			secondRead.promise.then(() => true),
			pending.then(() => false),
		])
		expect(reached).toBe(true)
		if (change === "replaced") {
			current = replacement
			stamp = "1:3:1048581:42000000000:42000000001"
		} else if (change === "removed") {
			current = null
		} else if (change === "truncated") {
			current = original.subarray(0, chunkSize + 2)
			stamp = "1:2:1048578:42000000000:42000000001"
		} else if (change === "rewritten") {
			current = replacement
			stamp = "1:2:1048581:42000000000:42000000001"
		}
		const concurrentState = current
		resume.resolve()
		const result = await pending
		expect(reads.slice(0, 2)).toEqual([
			{ offset: 0, length: chunkSize },
			{ offset: chunkSize, length: 5 },
		])
		if (change === "stable") {
			expect(result.isError).toBe(false)
			expect(writes).toHaveLength(1)
			expect(
				current?.equals(
					Buffer.concat([Buffer.from(afterEdit), original.subarray(afterEdit.length)]),
				),
			).toBe(true)
		} else {
			expect(result).toMatchObject({
				isError: true,
				content: [{ type: "text", text: expect.stringContaining("File changed while reading") }],
			})
			expect(writes).toHaveLength(0)
			expect(current === concurrentState).toBe(true)
		}
	},
)

describe("a command whose memory changes cannot be written back", () => {
	const printed = {
		content: [{ type: "text" as const, text: "tmp-ms/a.md\nwrote" }],
		isError: false,
	}
	const archived = new Error(
		"Failed to write memory 'tmp-ms/b.md': The memory store tmp-ms was archived, so changes to it are not saved.",
	)

	it("keeps what the command printed and adds why its memory changes were not saved", async () => {
		expect(
			await commandThenMemory(
				() => Promise.resolve(printed),
				() => Promise.reject(archived),
				new AbortController().signal,
			),
		).toEqual({
			content: [
				{ type: "text", text: "tmp-ms/a.md\nwrote" },
				{ type: "text", text: `\n${archived.message}` },
			],
			isError: false,
		})
	})

	it("passes the failure on when the call was stopped", async () => {
		const stopped = new AbortController()
		stopped.abort()
		await expect(
			commandThenMemory(
				() => Promise.resolve(printed),
				() => Promise.reject(archived),
				stopped.signal,
			),
		).rejects.toBe(archived)
	})
})
