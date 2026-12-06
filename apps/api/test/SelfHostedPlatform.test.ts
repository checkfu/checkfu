import { describe, expect, it } from "@effect/vitest"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Result from "effect/Result"
import { makePlatformSandboxes } from "../src/Sandbox/PlatformSandboxes.ts"
import { selfHostedPlatform } from "../src/SelfHosted/SelfHostedPlatform.ts"
import { INLINE_WORK_BYTES, makeWorkQueue } from "../src/SelfHosted/WorkQueue.ts"
import type { WorkItem, WorkQueue, WorkResult } from "../src/SelfHosted/WorkQueue.ts"

const INCARNATION = "0123456789abcdef0123456789abcdef"
const MARKER = "/root/.checkfu/incarnation"

interface Seen {
	readonly op: WorkItem["op"]
	readonly session: string
	readonly command: ReadonlyArray<string>
	readonly cwd: string | null
	readonly env: Readonly<Record<string, string>>
	readonly stdin: string | null
}

const fakeRunner = (queue: WorkQueue, seen: Array<Seen>, answer: (item: Seen) => WorkResult) =>
	Effect.forever(
		Effect.gen(function* () {
			for (const item of yield* queue.lease("fake", 16, "1 second")) {
				const guarded = item.argv[2]?.includes("read_marker") === true && item.argv[3] === "guard"
				const marking = item.argv[2]?.includes("incarnation") === true && !guarded
				const command = guarded ? item.argv.slice(6) : marking ? ["mark"] : item.argv
				const stdin =
					item.stdin_base64 === null
						? null
						: Result.getOrThrow(Base64.decodeString(item.stdin_base64))
				const call: Seen = {
					op: item.op,
					session: item.session_id,
					command,
					cwd: item.cwd,
					env: item.env,
					stdin,
				}
				seen.push(call)
				yield* queue.result(
					"fake",
					item.id,
					marking
						? { exit_code: 0, stdout: `${INCARNATION}\n${MARKER}`, stderr: "" }
						: answer(call),
				)
			}
		}),
	)

const sandboxesOver = (queue: WorkQueue) =>
	makePlatformSandboxes(Effect.succeed(selfHostedPlatform(queue.submit))).pipe(
		Effect.provideService(RuntimeContext, {} as RuntimeContext["Service"]),
	)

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
			expect(failed.message).toContain("the container is gone")
		}),
	)

	it.live("refuses inputs over 1 MiB before queueing them", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue()
			const seen: Array<Seen> = []
			yield* Effect.forkChild(
				fakeRunner(queue, seen, () => ({ exit_code: 0, stdout: "", stderr: "" })),
			)
			const sandbox = yield* Effect.flatMap(sandboxesOver(queue), (sandboxes) =>
				sandboxes.open("sesn_3"),
			)
			const failed = yield* Effect.flip(
				sandbox.writeFile("/workspace/big", new Uint8Array(INLINE_WORK_BYTES + 1)),
			)
			expect(failed.message).toContain("over 1 MiB")
			expect(seen.map(({ op }) => op)).toEqual(["start", "exec"])
		}),
	)
})
