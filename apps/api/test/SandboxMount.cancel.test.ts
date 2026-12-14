import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import type { ExecResult, Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { withCallSignal } from "../src/Workspace/CallSignal.ts"
import { WRITE_FILE } from "../src/Sandbox/WriteFile.ts"
import { makeSandboxMount } from "../src/Workspace/SandboxMount.ts"

const file = () => new Blob(["contents"]).stream()

const fakeSandbox = (
	write?: (path: string) => Promise<void>,
	run?: (command: ReadonlyArray<string>) => Promise<ExecResult | void>,
) => {
	const calls: Array<ReadonlyArray<string>> = []
	const users: Array<string | undefined> = []
	const sandbox: Sandbox = {
		incarnation: "fixture",
		readFile: () => Effect.succeed(new Uint8Array()),
		readTextFile: () => Effect.succeed(""),
		exec: (args, options) =>
			Effect.promise(async () => {
				const command = typeof args === "string" ? [args] : args
				users.push(options?.user)
				const written = command[2] === WRITE_FILE ? command[4] : undefined
				if (written !== undefined) {
					calls.push(["write", written])
					await write?.(written)
					return { exitCode: 0, stdout: "", stderr: "" }
				}
				calls.push(command)
				const result = await run?.(command)
				return (
					result ?? {
						exitCode: 0,
						stdout: command[2]?.includes("mktemp") === true ? "/workspace/.checkfu-fixture\n" : "",
						stderr: "",
					}
				)
			}),
		writeFile: () => Effect.die(new Error("Expected the write to run as a command")),
	}
	const admissionSignals: Array<AbortSignal | undefined> = []
	const mount = makeSandboxMount("/workspace", (dispatch, signal, access) => {
		admissionSignals.push(signal)
		return Effect.runPromise(
			dispatch(sandbox),
			signal === undefined || access?.retainOutcome === true ? {} : { signal },
		)
	})
	return { mount, calls, users, admissionSignals }
}

it("cancels a paused body promptly without dispatching a write or cancelling a sibling", async () => {
	const { mount, calls } = fakeSandbox()
	const abort = new AbortController()
	const pulled = Promise.withResolvers<void>()
	const blocked = Promise.withResolvers<void>()
	const cancellation = Promise.withResolvers<unknown>()
	const body = new ReadableStream<Uint8Array>(
		{
			pull: () => {
				pulled.resolve()
				return blocked.promise
			},
			cancel: (reason: unknown) => {
				cancellation.resolve(reason)
				return blocked.promise
			},
		},
		{ highWaterMark: 0 },
	)
	const pending = withCallSignal(abort.signal, () =>
		mount.writeFile!("cancelled", body, { exclusive: true }),
	)
	const reason = new Error("Stopped")
	const result = expect(pending).rejects.toBe(reason)
	await pulled.promise
	abort.abort(reason)
	await result
	expect(await cancellation.promise).toBe(reason)
	expect(body.locked).toBe(false)
	await withCallSignal(new AbortController().signal, () => mount.writeFile!("sibling", file(), {}))
	expect(calls).toEqual([["write", "/workspace/sibling"]])
	blocked.resolve()
})

it("runs every operation as the agent's user", async () => {
	const { mount, users } = fakeSandbox(undefined, async (args) =>
		args[0] === "/usr/bin/python3"
			? { exitCode: 0, stdout: "", stderr: "81a4 0 42 1:2:0:42000000000:42000000000" }
			: undefined,
	)
	await mount.stat("file")
	await mount.readdir("directory")
	await mount.readFile("file")
	await mount.writeFile!("file", file(), { mode: 0o640 })
	await mount.writeFile!("new", file(), { exclusive: true })
	await mount.mkdir!("directory", {})
	await mount.rm!("file", {})
	await mount.rename!("before", "after", {})
	await mount.chmod!("file", 0o600, {})
	expect(users).toHaveLength(13)
	expect(new Set(users)).toEqual(new Set(["agent"]))
})

it("makes a missing mount root as root, and looks again as the agent's user", async () => {
	let made = false
	const { mount, calls, users } = fakeSandbox(undefined, async (args) => {
		if (args[2]?.includes("mkdir -p") === true) {
			made = true
			return undefined
		}
		return made
			? { exitCode: 0, stdout: "41fd 0 42", stderr: "" }
			: { exitCode: 44, stdout: "", stderr: "" }
	})
	expect((await mount.stat(""))?.type).toBe("dir")
	expect(users).toEqual(["agent", undefined, "agent"])
	expect(calls[1]?.slice(3)).toEqual(["sh", "/workspace"])
	expect(await mount.stat("")).not.toBeNull()
	expect(users).toHaveLength(4)
})

it("refuses mount operations before dispatch when the option signal is aborted", async () => {
	const { mount, calls } = fakeSandbox()
	const reason = new Error("Stopped")
	const signal = AbortSignal.abort(reason)
	await expect(mount.writeFile!("write", file(), { signal })).rejects.toBe(reason)
	await expect(mount.stat("", { signal })).rejects.toBe(reason)
	await expect(mount.readdir("", { signal })).rejects.toBe(reason)
	await expect(mount.readFile("read", { signal })).rejects.toBe(reason)
	await expect(mount.mkdir!("mkdir", { signal })).rejects.toBe(reason)
	await expect(mount.rm!("rm", { signal })).rejects.toBe(reason)
	await expect(mount.rename!("before", "after", { signal })).rejects.toBe(reason)
	await expect(mount.chmod!("chmod", 0o600, { signal })).rejects.toBe(reason)
	expect(calls).toEqual([])
})

it("only cleans its reservation after cancellation during staging", async () => {
	const writing = Promise.withResolvers<void>()
	const finish = Promise.withResolvers<void>()
	const { mount, calls } = fakeSandbox(() => {
		writing.resolve()
		return finish.promise
	})
	const option = new AbortController()
	const reason = new Error("Stopped")
	const pending = withCallSignal(new AbortController().signal, () =>
		mount.writeFile!("target", file(), { signal: option.signal, exclusive: true, mode: 0o640 }),
	)
	const rejection = expect(pending).rejects.toBe(reason)
	await writing.promise
	option.abort(reason)
	finish.resolve()
	await rejection
	expect(calls).toEqual([
		["sh", "-c", expect.stringContaining("mktemp"), "sh", "/workspace", "/workspace/target"],
		["write", "/workspace/.checkfu-fixture/file"],
		[
			"sh",
			"-c",
			expect.stringContaining("rmdir"),
			"sh",
			"/workspace/.checkfu-fixture/file",
			"/workspace/.checkfu-fixture",
		],
	])
})

it("waits for an already-dispatched placement before deleting its staging file", async () => {
	const placing = Promise.withResolvers<void>()
	const finish = Promise.withResolvers<void>()
	const { mount, calls, admissionSignals } = fakeSandbox(undefined, (args) => {
		if (args[2]?.includes("linkSync") === true) {
			placing.resolve()
			return finish.promise
		}
		return Promise.resolve()
	})
	const controller = new AbortController()
	const pending = mount.writeFile!("target", file(), { signal: controller.signal, exclusive: true })
	await placing.promise
	expect(admissionSignals).toEqual([controller.signal, controller.signal, controller.signal])
	controller.abort()
	await new Promise<void>((resolve) => {
		setTimeout(resolve, 0)
	})
	expect(calls.some((args) => args[2]?.startsWith("rm -f --") === true)).toBe(false)
	finish.resolve()
	await pending
	expect(calls.at(-1)).toEqual([
		"sh",
		"-c",
		expect.stringContaining("rmdir"),
		"sh",
		"/workspace/.checkfu-fixture/file",
		"/workspace/.checkfu-fixture",
	])
})

it("rejects a first chunk whose bytes do not match its reported file size", async () => {
	const { mount } = fakeSandbox(undefined, async () => ({
		exitCode: 0,
		stdout: Buffer.from("short").toString("base64"),
		stderr: "81a4 8 42 1:2:8:42000000000:42000000000",
	}))
	await expect(mount.readFile("draft")).rejects.toMatchObject({
		code: "EAGAIN",
		message: expect.stringContaining("File changed while reading"),
	})
})

const chunkSize = 1024 * 1024
const readReply = (length: number): ExecResult => ({
	exitCode: 0,
	stdout: Buffer.alloc(length).toString("base64"),
	stderr: `81a4 ${chunkSize + 1} 42 1:2:${chunkSize + 1}:42000000000:42000000000`,
})

it.each(["short", "changed kind"] as const)("rejects a %s follow-up chunk", async (failure) => {
	const { mount } = fakeSandbox(undefined, async (args) => {
		if (Number(args.at(-2)) === 0) {
			return readReply(chunkSize)
		}
		return failure === "short" ? readReply(0) : { exitCode: 45, stdout: "", stderr: "" }
	})
	const opened = await mount.readFile("draft")
	if (opened === null) {
		throw new Error("Expected an open file")
	}
	const reader = opened.body.getReader()
	try {
		expect((await reader.read()).value?.byteLength).toBe(chunkSize)
		await expect(reader.read()).rejects.toMatchObject({
			code: "EAGAIN",
			message: expect.stringContaining("File changed while reading"),
		})
	} finally {
		reader.releaseLock()
	}
})

it("cancels an in-flight follow-up chunk using the caller's signal", async () => {
	const second = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const { mount, calls, admissionSignals } = fakeSandbox(undefined, async (args) => {
		const offset = Number(args.at(-2))
		if (offset !== 0) {
			second.resolve()
			await release.promise
		}
		return readReply(offset === 0 ? chunkSize : 1)
	})
	const controller = new AbortController()
	const opened = await mount.readFile("draft", { signal: controller.signal })
	if (opened === null) {
		throw new Error("Expected an open file")
	}
	const reader = opened.body.getReader()
	try {
		const first = await reader.read()
		expect(first.value?.byteLength).toBe(chunkSize)
		const stopped = expect(reader.read()).rejects.toBeDefined()
		await second.promise
		controller.abort(new Error("Stopped"))
		await stopped
		expect(admissionSignals).toEqual([controller.signal, controller.signal])
		expect(calls.map((args) => args.slice(-2))).toEqual([
			["0", String(chunkSize)],
			[String(chunkSize), "1"],
		])
	} finally {
		release.resolve()
		reader.releaseLock()
	}
})
