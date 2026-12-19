import { describe, expect, it } from "@effect/vitest"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Result from "effect/Result"
import { makePlatformSandboxes } from "../src/Sandbox/PlatformSandboxes.ts"
import { selfHostedPlatform } from "../src/SelfHosted/SelfHostedPlatform.ts"
import { INLINE_WORK_BYTES, makeWorkQueue } from "../src/SelfHosted/WorkQueue.ts"
import type { WorkItem, WorkQueue, WorkResult } from "../src/SelfHosted/WorkQueue.ts"
import type { WorkBodyPort } from "../src/SelfHosted/SelfHostedPlatform.ts"
import { MAX_WORK_BODY_BYTES } from "@checkfu/sdk/Limits"

const INCARNATION = "0123456789abcdef0123456789abcdef"
const MARKER = "/root/.checkfu/incarnation"

interface Seen {
	readonly op: WorkItem["op"]
	readonly session: string
	readonly command: ReadonlyArray<string>
	readonly cwd: string | null
	readonly env: Readonly<Record<string, string>>
	readonly stdin: string | null
	readonly allowedHosts: ReadonlyArray<string> | null | undefined
}

const memoryBodies = () => {
	const held = new Map<string, Uint8Array>()
	let next = 0
	const port = {
		store: (bytes: Uint8Array) =>
			Effect.sync(() => {
				next += 1
				held.set(`file_${next}`, bytes)
				return `file_${next}`
			}),
		take: (id: string) =>
			Effect.sync(() => {
				const bytes = held.get(id) ?? null
				held.delete(id)
				return bytes
			}),
		drop: (id: string) => Effect.sync(() => void held.delete(id)),
	} satisfies WorkBodyPort
	return { held, port }
}

type Bodies = ReturnType<typeof memoryBodies>

const fakeRunner = (
	queue: WorkQueue,
	seen: Array<Seen>,
	answer: (item: Seen) => WorkResult,
	bodies: Bodies = memoryBodies(),
) =>
	Effect.forever(
		Effect.gen(function* () {
			for (const item of yield* queue.lease("fake", 16, "1 second")) {
				const guarded = item.argv[2]?.includes("read_marker") === true && item.argv[3] === "guard"
				const marking = item.argv[2]?.includes("incarnation") === true && !guarded
				const command = guarded ? item.argv.slice(6) : marking ? ["mark"] : item.argv
				const stdin =
					item.stdin_base64 !== null
						? Result.getOrThrow(Base64.decodeString(item.stdin_base64))
						: item.stdin_file !== null
							? new TextDecoder().decode(bodies.held.get(item.stdin_file))
							: null
				const call: Seen = {
					op: item.op,
					session: item.session_id,
					command,
					cwd: item.cwd,
					env: item.env,
					stdin,
					allowedHosts: item.allowed_hosts,
				}
				seen.push(call)
				const answered = answer(call)
				const result: WorkResult =
					"stdout" in answered && answered.stdout.length > INLINE_WORK_BYTES
						? {
								exit_code: answered.exit_code,
								stdout_file: yield* bodies.port.store(new TextEncoder().encode(answered.stdout)),
								stderr: answered.stderr,
							}
						: answered
				yield* queue.result(
					"fake",
					item.id,
					marking ? { exit_code: 0, stdout: `${INCARNATION}\n${MARKER}`, stderr: "" } : result,
				)
			}
		}),
	)

const sandboxesOver = (
	queue: WorkQueue,
	bodies: Bodies = memoryBodies(),
	allowedHosts: () => ReadonlyArray<string> | null = () => null,
) =>
	makePlatformSandboxes(
		Effect.succeed(selfHostedPlatform(queue.submit, bodies.port, allowedHosts)),
	).pipe(Effect.provideService(RuntimeContext, {} as RuntimeContext["Service"]))

describe("self-hosted platform", () => {
	it.live("turns machine start, commands, file writes and removal into work items", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue()
			const seen: Array<Seen> = []
			yield* Effect.forkChild(
				fakeRunner(queue, seen, (call) =>
					call.op === "exec" && call.command[0] === "echo"
						? { exit_code: 0, stdout: "hi\n", stderr: "" }
						: { exit_code: 0, stdout: "", stderr: "" },
				),
			)
			const sandboxes = yield* sandboxesOver(queue)

			const sandbox = yield* sandboxes.open("sesn_1")
			expect(sandbox.incarnation).toBe(INCARNATION)
			const ran = yield* sandbox.exec(["echo", "hi"], { cwd: "/workspace", env: { A: "1" } })
			expect(ran).toEqual({ exitCode: 0, stdout: "hi\n", stderr: "" })
			yield* sandbox.writeFile("/workspace/a.txt", "hello")
			yield* sandboxes.remove("sesn_1")

			expect(seen.map(({ op, session }) => `${op}:${session}`)).toEqual([
				"start:sesn_1",
				"exec:sesn_1",
				"exec:sesn_1",
				"exec:sesn_1",
				"remove:sesn_1",
			])
			expect(seen[2]).toMatchObject({
				command: ["echo", "hi"],
				cwd: "/workspace",
				env: { A: "1" },
				stdin: null,
			})
			expect(seen[3]?.command.slice(-1)).toEqual(["/workspace/a.txt"])
			expect(seen[3]?.stdin).toBe("hello")
		}),
	)

	it.live("gives each item the environment's allowlist as it is when the item is sent", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue()
			const seen: Array<Seen> = []
			yield* Effect.forkChild(
				fakeRunner(queue, seen, () => ({ exit_code: 0, stdout: "", stderr: "" })),
			)
			let hosts: ReadonlyArray<string> | null = ["registry.npmjs.org"]
			const sandboxes = yield* sandboxesOver(queue, memoryBodies(), () => hosts)
			const sandbox = yield* sandboxes.open("sesn_1")
			yield* sandbox.exec(["true"])
			hosts = ["github.com"]
			yield* sandbox.exec(["true"])
			hosts = null
			yield* sandbox.exec(["true"])
			expect(seen.map(({ op, allowedHosts }) => [op, allowedHosts])).toEqual([
				["start", ["registry.npmjs.org"]],
				["exec", ["registry.npmjs.org"]],
				["exec", ["registry.npmjs.org"]],
				["exec", ["github.com"]],
				["exec", null],
			])
		}),
	)

	it.live("surfaces a failed or lost item as a SandboxError", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue()
			yield* Effect.forkChild(
				fakeRunner(queue, [], (call) =>
					call.op === "start"
						? { exit_code: 0, stdout: "", stderr: "" }
						: { error: "the container is gone" },
				),
			)
			const sandboxes = yield* sandboxesOver(queue)
			const sandbox = yield* sandboxes.open("sesn_2")
			const failed = yield* Effect.flip(sandbox.exec(["true"]))
			expect(failed._tag).toBe("SandboxError")
			expect(failed.message).toBe("the container is gone")
		}),
	)

	it.live("moves inputs and outputs over 1 MiB through stored bodies", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue()
			const bodies = memoryBodies()
			const seen: Array<Seen> = []
			yield* Effect.forkChild(
				fakeRunner(
					queue,
					seen,
					(call) => ({ exit_code: 0, stdout: call.stdin ?? "", stderr: "" }),
					bodies,
				),
			)
			const sandbox = yield* Effect.flatMap(sandboxesOver(queue, bodies), (sandboxes) =>
				sandboxes.open("sesn_3"),
			)
			const big = "x".repeat(3 * 1024 * 1024)
			const ran = yield* sandbox.exec(["cat"], { stdin: big })
			expect(ran.stdout.length).toBe(big.length)
			expect(ran.stdout === big).toBe(true)
			expect(seen.at(-1)?.stdin?.length).toBe(big.length)
			expect(bodies.held.size).toBe(0)

			const tooBig = yield* Effect.flip(
				sandbox.writeFile("/workspace/big", new Uint8Array(MAX_WORK_BODY_BYTES + 1)),
			)
			expect(tooBig.message).toContain(`at most ${MAX_WORK_BODY_BYTES} bytes`)
			expect(seen.map(({ op }) => op)).toEqual(["start", "exec", "exec"])
		}),
	)

	it.live("fails clearly when a stored output is gone", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue()
			const sandbox = yield* Effect.flatMap(sandboxesOver(queue), (sandboxes) =>
				Effect.andThen(
					Effect.forkChild(
						Effect.forever(
							Effect.gen(function* () {
								for (const item of yield* queue.lease("fake", 16, "1 second")) {
									const marking = item.argv[2]?.includes("incarnation") === true
									yield* queue.result(
										"fake",
										item.id,
										item.op === "exec" && !marking
											? { exit_code: 0, stdout_file: "file_missing", stderr: "" }
											: { exit_code: 0, stdout: `${INCARNATION}\n${MARKER}`, stderr: "" },
									)
								}
							}),
						),
					),
					sandboxes.open("sesn_4"),
				),
			)
			const failed = yield* Effect.flip(sandbox.exec(["true"]))
			expect(failed.message).toContain("expired before it was read")
		}),
	)
})
