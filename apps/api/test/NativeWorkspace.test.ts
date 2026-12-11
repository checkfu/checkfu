import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { workspaceOver } from "../src/Harness/SessionHostPorts.ts"
import type { Sandbox, SandboxExecOptions } from "../src/Sandbox/Sandboxes.ts"
import { createMachineEgress } from "../src/Workspace/MachineEgress.ts"
import { runMachineCommand } from "../src/Workspace/MachineCommand.ts"
import {
	makeNativeWorkspaceFs,
	makeNativeWorkspaceSkills,
	makeNativeWorkspaceWeb,
	resolveNativeFsPath,
	runNativeWorkspaceOperation,
	toNativeShellResult,
} from "../src/Workspace/NativeWorkspace.ts"
import type { NativeWorkspaceFsHandle } from "../src/Workspace/NativeWorkspace.ts"
import { makeWorkspaceMachine } from "../src/Workspace/WorkspaceMachine.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const createFakeFs = (initial: Record<string, string>): NativeWorkspaceFsHandle => {
	const files = new Map<string, Uint8Array>()
	const dirs = new Set<string>(["/", "/workspace", "/mnt", "/mnt/skills", "/mnt/session/outputs"])
	const addParentDirs = (path: string) => {
		const parts = path.split("/").filter(Boolean)
		let acc = ""
		for (let i = 0; i < parts.length - 1; i += 1) {
			acc += `/${parts[i]}`
			dirs.add(acc)
		}
	}
	for (const [path, text] of Object.entries(initial)) {
		addParentDirs(path)
		files.set(path, encoder.encode(text))
	}

	const statOrThrow = async (path: string) => {
		const data = files.get(path)
		if (data !== undefined) {
			return {
				name: path.split("/").at(-1) ?? "",
				inode: 1,
				mode: 0o644,
				mtime: 100,
				size: data.byteLength,
				isFile: true,
				isDirectory: false,
				isSymbolicLink: false,
			}
		}
		if (dirs.has(path)) {
			return {
				name: path.split("/").at(-1) ?? "",
				inode: 2,
				mode: 0o755,
				mtime: 100,
				size: 0,
				isFile: false,
				isDirectory: true,
				isSymbolicLink: false,
			}
		}
		const enoent = Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" })
		throw enoent
	}

	return {
		stat: statOrThrow,
		lstat: statOrThrow,
		readFile: async (path: string) => {
			const data = files.get(path)
			if (data === undefined) {
				throw new Error(`ENOENT: ${path}`)
			}
			return new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(data)
					controller.close()
				},
			})
		},
		writeFile: async (path: string, content: unknown) => {
			addParentDirs(path)
			const bytes = ArrayBuffer.isView(content)
				? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
				: typeof content === "string"
					? encoder.encode(content)
					: new Uint8Array()
			files.set(path, new Uint8Array(bytes))
		},
		mkdir: async (path: string) => {
			addParentDirs(`${path}/x`)
		},
		rm: async (path: string) => {
			files.delete(path)
		},
		readdir: async (dir: string) => {
			const prefix = dir === "/" ? "/" : `${dir}/`
			const seen = new Map<
				string,
				{
					name: string
					parentPath: string
					size: number
					mtime: number
					isFile: boolean
					isDirectory: boolean
					isSymbolicLink: boolean
				}
			>()
			for (const [key, data] of files) {
				if (!key.startsWith(prefix)) {
					continue
				}
				const rest = key.slice(prefix.length)
				const slash = rest.indexOf("/")
				if (slash === -1) {
					seen.set(rest, {
						name: rest,
						parentPath: dir,
						size: data.byteLength,
						mtime: 100,
						isFile: true,
						isDirectory: false,
						isSymbolicLink: false,
					})
				} else {
					const name = rest.slice(0, slash)
					if (!seen.has(name)) {
						seen.set(name, {
							name,
							parentPath: dir,
							size: 0,
							mtime: 100,
							isFile: false,
							isDirectory: true,
							isSymbolicLink: false,
						})
					}
				}
			}
			return [...seen.values()]
		},
	}
}

describe("G1 native workspace seams (PR 15)", () => {
	it("resolves workspace relative paths and preserves /mnt mount roots", () => {
		expect(resolveNativeFsPath("")).toBe("/workspace")
		expect(resolveNativeFsPath(".")).toBe("/workspace")
		expect(resolveNativeFsPath("notes/todo.md")).toBe("/workspace/notes/todo.md")
		expect(resolveNativeFsPath("/workspace/a.txt")).toBe("/workspace/a.txt")
		expect(resolveNativeFsPath("/mnt/session/outputs/out.txt")).toBe("/mnt/session/outputs/out.txt")
		expect(resolveNativeFsPath("mnt/session/outputs/out.txt")).toBe("/mnt/session/outputs/out.txt")
		expect(resolveNativeFsPath("workspace/src/app.ts")).toBe("/workspace/src/app.ts")
	})

	it("bridges fs, skills, shell, and C15 egress web fetch through workspaceOver", async () => {
		const fakeFs = createFakeFs({
			"/workspace/hello.txt": "hello native\n",
			"/mnt/skills/review/SKILL.md": [
				"---",
				"name: code-review",
				"description: Review pull requests cleanly.",
				"---",
				"Always check edge cases.",
			].join("\n"),
		})

		const nativeFs = makeNativeWorkspaceFs(fakeFs)
		expect(await nativeFs.stat("hello.txt")).toMatchObject({ type: "file", size: 13 })
		expect(decoder.decode(await nativeFs.readBytes("hello.txt"))).toBe("hello native\n")
		await nativeFs.writeBytes("sub/created.txt", encoder.encode("created"))
		expect(decoder.decode(await nativeFs.readBytes("/workspace/sub/created.txt"))).toBe("created")
		expect((await nativeFs.listDir("/workspace")).map((e) => e.name).sort()).toEqual([
			"hello.txt",
			"sub",
		])
		await nativeFs.deleteFile("sub/created.txt")
		expect(await nativeFs.stat("sub/created.txt")).toBeUndefined()

		const skills = makeNativeWorkspaceSkills(fakeFs)
		expect(await skills.list()).toMatchObject([
			{
				name: "code-review",
				description: "Review pull requests cleanly.",
				path: "/mnt/skills/review/SKILL.md",
			},
		])
		expect(await skills.get("code-review")).toMatchObject({ name: "code-review" })
		expect(await skills.get("../escape")).toBeUndefined()

		const egress = createMachineEgress({
			allowedHosts: () => ["docs.example.com"],
			fetch: async (request) =>
				new Response(`fetched:${request.url}`, {
					status: 200,
					headers: { "content-type": "text/plain" },
				}),
		})
		const webFetch = makeNativeWorkspaceWeb(egress)
		expect(await webFetch({ url: "https://docs.example.com/guide" })).toMatchObject({
			statusCode: 200,
			contentType: "text/plain",
			body: "fetched:https://docs.example.com/guide",
		})
		expect(await webFetch({ url: "https://blocked.example.com/secret" })).toMatchObject({
			statusCode: 403,
		})
		await expect(webFetch({ url: "file:///etc/passwd" })).rejects.toThrow(
			"Unsupported URL protocol",
		)

		expect(
			toNativeShellResult({ content: [{ type: "text", text: "ok\n" }], isError: false }, false),
		).toEqual({ exitCode: 0, stdout: "ok\n", stderr: "" })
		expect(
			toNativeShellResult(
				{ content: [{ type: "text", text: "boom\n[Exit code 2.]" }], isError: true },
				false,
			),
		).toEqual({ exitCode: 2, stdout: "boom\n[Exit code 2.]", stderr: "" })

		const commands: Array<{
			readonly argv: ReadonlyArray<string>
			readonly cwd: string
			readonly env?: Readonly<Record<string, string>>
			readonly stdin?: string
		}> = []
		const port = workspaceOver(
			{
				enterHarnessWorkspace: () => Effect.succeed(true),
				runHarnessWorkspaceTool: () => Effect.succeed({ content: [], isError: false }),
				stopHarnessWorkspaceTask: () => Effect.void,
				saveToolResultFiles: () => Effect.succeed(true),
				runNativeWorkspaceOperation: (_session, op) =>
					Effect.promise(() =>
						runNativeWorkspaceOperation(
							op,
							{
								onActive: (work) => work(fakeFs),
								runCommand: async (argv, settings) => {
									commands.push({
										argv,
										cwd: settings.cwd,
										...(settings.env === undefined ? {} : { env: settings.env }),
										...(settings.stdin === undefined ? {} : { stdin: settings.stdin }),
									})
									return { content: [{ type: "text", text: "ran-ok" }], isError: false }
								},
								egress,
							},
							new AbortController().signal,
						),
					),
			},
			Effect.runPromise,
		)("ses_native")

		expect(await port.enter(2)).toBe(true)
		expect(port.native).toBeDefined()
		const shellRes = await port.native!.shell!.exec({
			command: "echo hi",
			cwd: "/workspace",
			timeoutMs: 30_000,
		})
		expect(shellRes).toEqual({ exitCode: 0, stdout: "ran-ok", stderr: "" })
		expect(commands).toEqual([{ argv: ["bash", "-c", "echo hi"], cwd: "/workspace" }])

		const envAndStdinRes = await port.native!.shell!.exec({
			command: "cat",
			cwd: "sub",
			timeoutMs: 5000,
			env: { CUSTOM_FLAG: "enabled", NODE_ENV: "test" },
			stdin: "hello from stdin\n",
		})
		expect(envAndStdinRes).toEqual({ exitCode: 0, stdout: "ran-ok", stderr: "" })
		expect(commands.at(-1)).toEqual({
			argv: ["bash", "-c", "cat"],
			cwd: "/workspace/sub",
			env: { CUSTOM_FLAG: "enabled", NODE_ENV: "test" },
			stdin: "hello from stdin\n",
		})
		expect((await port.native!.skills!.list()).map((s) => s.name)).toEqual(["code-review"])
		expect(
			(await port.native!.web!.fetch!({ url: "https://docs.example.com/ok" })).statusCode,
		).toBe(200)
	})

	it("forwards shellExec env and stdin through WorkspaceMachine and runMachineCommand to Sandbox.exec", async () => {
		const recorded: Array<{
			readonly argv: ReadonlyArray<string>
			readonly options: SandboxExecOptions | undefined
		}> = []
		const sandbox: Sandbox = {
			incarnation: "inc-shell",
			exec: (command, options) => {
				const argv = typeof command === "string" ? [command] : [...command]
				recorded.push({ argv, options })
				return Effect.succeed({ exitCode: 0, stdout: "echoed", stderr: "6 0\n" })
			},
			readFile: () => Effect.succeed(new Uint8Array()),
			readTextFile: () => Effect.succeed(""),
			writeFile: () => Effect.void,
		}

		await Effect.runPromise(
			runMachineCommand(sandbox, ["bash", "-c", "cat"], {
				cwd: "/workspace",
				seconds: 10,
				root: "/workspace",
				bytes: 4096,
				lines: 100,
				env: { CUSTOM_ENV: "1" },
				stdin: "payload",
			}),
		)
		const direct = recorded.at(-1)
		expect(direct?.options?.env).toEqual({ CUSTOM_ENV: "1" })
		expect(direct?.options?.stdin).toBe("payload")
		expect(direct?.argv[2]).toContain('if [ "$has_stdin" = 1 ]')
		expect(direct?.argv[11]).toBe("1")

		const kv = new Map<string, unknown>()
		const machine = makeWorkspaceMachine({
			sandboxes: {
				open: () => Effect.succeed(sandbox),
				remove: () => Effect.void,
			},
			key: "ses_shell",
			store: {
				get: (k) => kv.get(k) as never,
				put: (k, v) => {
					kv.set(k, v)
				},
				delete: (k) => {
					kv.delete(k)
				},
			},
			disk: {
				read: () => undefined,
				replace: () => Promise.resolve(),
			},
			directory: "/workspace",
			stored: {
				readdir: () => Promise.resolve([]),
				lstat: () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
				readlink: () => Promise.resolve(""),
				readFile: () =>
					Promise.resolve(
						new ReadableStream({
							start: (controller) => controller.close(),
						}),
					),
			},
			settled: () => Promise.resolve(),
			touched: () => undefined,
			environment: () => ({ MACHINE_CRED: "placeholder" }),
		})

		const result = await machine.command(
			["bash", "-c", "cat"],
			{
				cwd: "/workspace",
				seconds: 5,
				env: { CALLER_VAR: "ok" },
				stdin: "line-1\n",
			},
			undefined,
		)
		expect(result).toEqual({ content: [{ type: "text", text: "echoed" }], isError: false })
		const machineExec = recorded.find((entry) => entry.options?.stdin === "line-1\n")
		expect(machineExec?.options?.env).toMatchObject({
			MACHINE_CRED: "placeholder",
			GIT_AUTHOR_NAME: "Checkfu",
			CALLER_VAR: "ok",
		})
		expect(machineExec?.argv[11]).toBe("1")
	})
})
