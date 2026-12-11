import { sandboxContainerImage } from "@checkfu/harnesses/container-image"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
	handleRunnerRelayRequest,
	isRunnerRelayPath,
	RUNNER_ENVIRONMENT_HEADER,
	RUNNER_KEY_HEADER,
	RUNNER_RELAY_PATH_PREFIX,
} from "../src/Http/RunnerRelay.ts"
import { SANDBOX_TURN_TIMEOUT_MS } from "../src/Sandbox/Sandboxes.ts"
import type { Sandbox } from "../src/Sandbox/Sandboxes.ts"
import {
	AGENT_UNIX_USER,
	cleanG2SkillDirectories,
	G2_NATIVE_HARNESSES,
	G2_TURN_TIMEOUT_MS,
	g2SkillDirectory,
	HARNESS_HOME_DIR,
	HARNESS_SOCKET_DIR,
	HARNESS_UNIX_USER,
	materializeG2Skills,
	NATIVE_HARNESS_STATE_DIR,
	planG2SkillFiles,
} from "../src/Workspace/G2Bootstrap.ts"
import {
	NATIVE_RELAY_CONVERSATION_HEADER,
	NATIVE_RELAY_ORIGIN,
} from "../src/Workspace/MachineEgress.ts"

describe("Unified SandboxMachine image and bootstrap helpers", () => {
	it("provisions UID 1000 (harness), UID 1001 (agent), /run/checkfu-harness, and state dir in Sandbox.Dockerfile", () => {
		const { context, dockerfile: dockerfilePath } = sandboxContainerImage()
		const dockerfile = readFileSync(join(context, dockerfilePath), "utf8")
		expect(dockerfile).toContain("--login harness")
		expect(dockerfile).toContain("--gid 1001 agent")
		expect(dockerfile).toContain("--uid 1001")
		expect(dockerfile).toContain(HARNESS_SOCKET_DIR)
		expect(dockerfile).toContain(NATIVE_HARNESS_STATE_DIR)
		expect(dockerfile).toContain("chmod 0700 /run/checkfu-harness /var/lib/checkfu-harness/state")
		expect(dockerfile).toContain("chown harness:agent /workspace /mnt/session/outputs")
		expect(HARNESS_UNIX_USER).toBe("harness")
		expect(HARNESS_HOME_DIR).toBe("/home/harness")
		expect(AGENT_UNIX_USER).toBe("agent")
		expect(SANDBOX_TURN_TIMEOUT_MS).toBe(600_000)
		expect(G2_TURN_TIMEOUT_MS).toBe(600_000)
	})

	it("places every native harness skill directory under /home/harness outside /workspace and materializes real files", async () => {
		const harnesses = ["claude-code", "codex", "grok-build", "antigravity"] as const
		for (const harness of harnesses) {
			const dir = g2SkillDirectory(harness)
			expect(dir.startsWith("/home/harness/")).toBe(true)
			expect(dir.startsWith("/workspace")).toBe(false)
		}

		const written: Array<{ readonly path: string; readonly content: string | Uint8Array }> = []
		const commands: Array<ReadonlyArray<string>> = []
		const fakeSandbox: Sandbox = {
			incarnation: "1",
			exec: (cmd) => {
				commands.push(typeof cmd === "string" ? [cmd] : cmd)
				return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
			},
			readFile: () => Effect.succeed(new Uint8Array()),
			readTextFile: () => Effect.succeed(""),
			writeFile: (path, content) => {
				written.push({ path, content })
				return Effect.void
			},
		}

		const root = await Effect.runPromise(
			materializeG2Skills(fakeSandbox, "antigravity", [
				{
					name: "release-check",
					content: "# Release Check\nRun tests.",
					files: [{ relativePath: "scripts/check.sh", content: "echo ok\n" }],
				},
			]),
		)
		expect(root).toBe("/home/harness/.antigravity/skills")
		expect(written).toEqual([
			{
				path: "/home/harness/.antigravity/skills/release-check/SKILL.md",
				content: "# Release Check\nRun tests.",
			},
			{
				path: "/home/harness/.antigravity/skills/release-check/scripts/check.sh",
				content: "echo ok\n",
			},
		])
		expect(commands.some((argv) => argv[0] === "chown" && argv[2] === "harness:harness")).toBe(true)
	})

	it("rejects traversal skill names and file paths", () => {
		expect(() => planG2SkillFiles("claude-code", [{ name: "../escape", content: "bad" }])).toThrow(
			"Invalid G2 skill name",
		)
		expect(() =>
			planG2SkillFiles("codex", [
				{
					name: "good-skill",
					content: "ok",
					files: [{ relativePath: "../../etc/passwd", content: "bad" }],
				},
			]),
		).toThrow("Invalid relative file path")
	})

	it("cleans stale native harness skill directories while optionally keeping the active harness", async () => {
		const removed: Array<string> = []
		const fakeSandbox: Sandbox = {
			incarnation: "1",
			exec: (cmd) => {
				const argv = typeof cmd === "string" ? [cmd] : cmd
				if (argv[0] === "rm") {
					removed.push(argv.at(-1) ?? "")
				}
				return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
			},
			readFile: () => Effect.succeed(new Uint8Array()),
			readTextFile: () => Effect.succeed(""),
			writeFile: () => Effect.void,
		}

		await Effect.runPromise(cleanG2SkillDirectories(fakeSandbox, "codex"))
		expect(removed).toEqual(
			G2_NATIVE_HARNESSES.filter((h) => h !== "codex").map((h) => g2SkillDirectory(h)),
		)

		removed.length = 0
		await Effect.runPromise(cleanG2SkillDirectories(fakeSandbox))
		expect(removed).toEqual(G2_NATIVE_HARNESSES.map((h) => g2SkillDirectory(h)))
	})
})

describe("Self-hosted runner host relay endpoint (/v1/runner/relay)", () => {
	const validEnvId = "env_00000000000000000000000000000001"
	const otherEnvId = "env_00000000000000000000000000000002"
	const validSession = "ses_00000000000000000000000000000001"

	it("matches only /v1/runner/relay paths", () => {
		expect(isRunnerRelayPath("/v1/runner/relay")).toBe(true)
		expect(isRunnerRelayPath("/v1/runner/relay/v1/messages")).toBe(true)
		expect(isRunnerRelayPath("/v1/runner/relay-other")).toBe(false)
		expect(isRunnerRelayPath("/v1/sessions")).toBe(false)
	})

	it("rejects invalid runner keys, enforces environment-session scoping, and streams relay chunks before EOF", async () => {
		const forwarded: Array<{
			readonly conversation: string
			readonly url: string
			readonly headers: Headers
			readonly bodyText: string
		}> = []
		let releaseSecondChunk!: () => void
		const secondChunkGate = new Promise<void>((resolve) => {
			releaseSecondChunk = resolve
		})

		const deps = {
			verifyRunnerKey: (envId: string, key: string) =>
				Effect.succeed(envId === validEnvId && key === "ckr_valid"),
			sessionEnvironmentId: (sessionId: string) =>
				Effect.succeed(sessionId === validSession ? validEnvId : otherEnvId),
			forwardRelay: async (conversation: string, request: Request) => {
				const bodyText = await request.text()
				forwarded.push({ conversation, url: request.url, headers: request.headers, bodyText })
				const encoder = new TextEncoder()
				const stream = new ReadableStream<Uint8Array>({
					async start(controller) {
						controller.enqueue(encoder.encode("data: first-chunk\n\n"))
						await secondChunkGate
						controller.enqueue(encoder.encode("data: second-chunk\n\n"))
						controller.close()
					},
				})
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				})
			},
		}

		// Bad runner key -> 401
		const unauth = await Effect.runPromise(
			handleRunnerRelayRequest(
				deps,
				new Request(`https://api.checkfu.example${RUNNER_RELAY_PATH_PREFIX}/v1/messages`, {
					method: "POST",
					headers: {
						[RUNNER_ENVIRONMENT_HEADER]: validEnvId,
						[RUNNER_KEY_HEADER]: "ckr_wrong",
						[NATIVE_RELAY_CONVERSATION_HEADER]: validSession,
					},
				}),
			),
		)
		expect(unauth.status).toBe(401)
		expect(forwarded).toHaveLength(0)

		// Valid runner key, wrong environment's session -> 403
		const crossEnv = await Effect.runPromise(
			handleRunnerRelayRequest(
				deps,
				new Request(`https://api.checkfu.example${RUNNER_RELAY_PATH_PREFIX}/v1/messages`, {
					method: "POST",
					headers: {
						[RUNNER_ENVIRONMENT_HEADER]: validEnvId,
						[RUNNER_KEY_HEADER]: "ckr_valid",
						[NATIVE_RELAY_CONVERSATION_HEADER]: "ses_00000000000000000000000000000099",
					},
				}),
			),
		)
		expect(crossEnv.status).toBe(403)
		expect(forwarded).toHaveLength(0)

		// Valid runner key & owned session -> streams first chunk BEFORE EOF, strips runner headers
		const ok = await Effect.runPromise(
			handleRunnerRelayRequest(
				deps,
				new Request(`https://api.checkfu.example${RUNNER_RELAY_PATH_PREFIX}/v1/messages?turn=1`, {
					method: "POST",
					headers: {
						[RUNNER_ENVIRONMENT_HEADER]: validEnvId,
						[RUNNER_KEY_HEADER]: "ckr_valid",
						[NATIVE_RELAY_CONVERSATION_HEADER]: validSession,
						authorization: "Bearer turn-lease",
					},
					body: '{"model":"claude"}',
				}),
			),
		)
		expect(ok.status).toBe(200)
		expect(forwarded).toHaveLength(1)
		expect(forwarded[0]!.conversation).toBe(validSession)
		expect(forwarded[0]!.url).toBe(`${NATIVE_RELAY_ORIGIN}/v1/messages?turn=1`)
		expect(forwarded[0]!.headers.get(RUNNER_KEY_HEADER)).toBeNull()
		expect(forwarded[0]!.headers.get(RUNNER_ENVIRONMENT_HEADER)).toBeNull()
		expect(forwarded[0]!.headers.get(NATIVE_RELAY_CONVERSATION_HEADER)).toBeNull()
		expect(forwarded[0]!.headers.get("authorization")).toBe("Bearer turn-lease")
		expect(forwarded[0]!.bodyText).toBe('{"model":"claude"}')

		const reader = ok.body!.getReader()
		const decoder = new TextDecoder()
		const first = await reader.read()
		expect(first.done).toBe(false)
		expect(decoder.decode(first.value)).toBe("data: first-chunk\n\n")
		// Release second chunk only AFTER observing first chunk before EOF!
		releaseSecondChunk()
		const second = await reader.read()
		expect(second.done).toBe(false)
		expect(decoder.decode(second.value)).toBe("data: second-chunk\n\n")
		const end = await reader.read()
		expect(end.done).toBe(true)

		const doubleSlash = await Effect.runPromise(
			handleRunnerRelayRequest(
				deps,
				new Request(
					`https://api.checkfu.example${RUNNER_RELAY_PATH_PREFIX}//evil.com/v1/messages`,
					{
						method: "POST",
						headers: {
							[RUNNER_ENVIRONMENT_HEADER]: validEnvId,
							[RUNNER_KEY_HEADER]: "ckr_valid",
							[NATIVE_RELAY_CONVERSATION_HEADER]: validSession,
						},
						body: "{}",
					},
				),
			),
		)
		expect(doubleSlash.status).toBe(200)
		expect(new URL(forwarded[1]!.url).origin).toBe(NATIVE_RELAY_ORIGIN)
		await doubleSlash.body?.cancel()
	})
})
