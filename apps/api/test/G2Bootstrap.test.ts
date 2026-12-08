import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { readFileSync } from "node:fs"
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
	buildG2PromptAppend,
	G2_TURN_TIMEOUT_MS,
	g2SkillDirectory,
	HARNESS_SOCKET_DIR,
	HARNESS_UNIX_USER,
	materializeG2Skills,
	planG2SkillFiles,
} from "../src/Workspace/G2Bootstrap.ts"
import {
	NATIVE_RELAY_CONVERSATION_HEADER,
	NATIVE_RELAY_ORIGIN,
} from "../src/Workspace/MachineEgress.ts"

const dockerfileUrl = new URL("../src/Sandbox/image/Dockerfile", import.meta.url)

describe("G2 SandboxMachine image and bootstrap helpers", () => {
	it("provisions UID 1000 (harness) and UID 1001 (agent) and /run/checkfu-harness in Sandbox Dockerfile", () => {
		const dockerfile = readFileSync(dockerfileUrl, "utf8")
		expect(dockerfile).toContain("--login harness")
		expect(dockerfile).toContain("--gid 1001 agent")
		expect(dockerfile).toContain("--uid 1001")
		expect(dockerfile).toContain(HARNESS_SOCKET_DIR)
		expect(dockerfile).toContain("chmod 0700 /run/checkfu-harness")
		expect(dockerfile).toContain("chown agent:agent /workspace")
		expect(HARNESS_UNIX_USER).toBe("harness")
		expect(AGENT_UNIX_USER).toBe("agent")
		expect(SANDBOX_TURN_TIMEOUT_MS).toBe(600_000)
		expect(G2_TURN_TIMEOUT_MS).toBe(600_000)
	})

	it("places every G2 harness skill directory outside /workspace and materializes real files", async () => {
		const harnesses = ["claude-code", "codex", "grok-build", "antigravity"] as const
		for (const harness of harnesses) {
			const dir = g2SkillDirectory(harness)
			expect(dir.startsWith("/home/agent/")).toBe(true)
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
		expect(root).toBe("/home/agent/.antigravity/skills")
		expect(written).toEqual([
			{
				path: "/home/agent/.antigravity/skills/release-check/SKILL.md",
				content: "# Release Check\nRun tests.",
			},
			{
				path: "/home/agent/.antigravity/skills/release-check/scripts/check.sh",
				content: "echo ok\n",
			},
		])
		expect(commands.some((argv) => argv[0] === "chown" && argv[2] === "agent:agent")).toBe(true)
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

	it("builds native prompt append instructions that preserve repo CLAUDE.md/AGENTS.md", () => {
		const append = buildG2PromptAppend({
			harness: "claude-code",
			agentSystem: "Follow deployment checklist.",
			systemContext: "Active repo: checkfu/checkfu",
			hasMemoryTools: true,
			hasFileTools: true,
		})
		expect(append).toContain("Follow deployment checklist.")
		expect(append).toContain("Active repo: checkfu/checkfu")
		expect(append).toContain(
			"Preserve repository instruction files (such as CLAUDE.md and AGENTS.md)",
		)
		expect(append).toContain("memory_write")
		expect(append).toContain("copy_upload_to_workspace")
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
