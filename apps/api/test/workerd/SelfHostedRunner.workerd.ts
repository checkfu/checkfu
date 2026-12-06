import { spawn, spawnSync } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildImage } from "./DockerSandboxPlatform.ts"
import type { FakeOpenAIAction, FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers, startPiSessionStack } from "./PiSessionStack.ts"
import { REPO_ROOT, sleep, userMessage, waitForDocker } from "./WorkerdStack.ts"

const IMAGE = fileURLToPath(new URL("../../src/Sandbox/image", import.meta.url))
const RUNNER_ID = "workerd-self-hosted"

const exited = (child: ChildProcess) =>
	new Promise<number | null>((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			resolve(child.exitCode)
		} else {
			child.once("exit", (code) => resolve(code))
		}
	})

const containers = () =>
	spawnSync("docker", ["ps", "-aq", "--filter", `label=checkfu.runner=${RUNNER_ID}`], {
		encoding: "utf8",
	})
		.stdout.split(/\s+/u)
		.filter((id) => id !== "")

describe("a self_hosted environment runs its sessions' machines on `checkfu runner`", () => {
	let fakeOpenAI: FakeOpenAIResponsesServer
	let baseUrl: string
	let stop: (() => Promise<void>) | undefined
	let agentId: string
	let environmentId: string
	let key: string
	let image: string
	let runner: ChildProcess | undefined
	const runnerLogs: Array<string> = []

	const helpers = piSessionHelpers({
		baseUrl: () => baseUrl,
		agentId: () => agentId,
		environmentId: () => environmentId,
	})

	const startRunner = () => {
		const child = spawn(
			"bun",
			[
				join(REPO_ROOT, "apps/cli/src/main.ts"),
				"runner",
				"--environment",
				environmentId,
				"--image",
				image,
				"--runner-id",
				RUNNER_ID,
			],
			{
				cwd: REPO_ROOT,
				env: { ...process.env, CHECKFU_BASE_URL: baseUrl, CHECKFU_RUNNER_KEY: key },
				stdio: ["ignore", "pipe", "pipe"],
			},
		)
		child.stdout?.on("data", (chunk: Buffer) => runnerLogs.push(chunk.toString("utf8")))
		child.stderr?.on("data", (chunk: Buffer) => runnerLogs.push(chunk.toString("utf8")))
		runner = child
		return child
	}

	const turn = async (
		sessionId: string,
		turnNumber: number,
		prompt: string,
		steps: ReadonlyArray<FakeOpenAIAction>,
	) => {
		fakeOpenAI.setHandler(
			(request) =>
				(request.lastUserText === prompt ? steps[request.toolOutputs.length] : undefined) ?? {
					kind: "reply",
					text: `Done: ${request.toolOutputs.join(" | ")}`,
				},
		)
		const sent = await helpers.apiJson(`/v1/sessions/${sessionId}/events`, {
			method: "POST",
			body: { events: [userMessage(prompt)] },
		})
		expect(sent.status, JSON.stringify(sent.body)).toBe(200)
		await helpers.waitForSession(
			sessionId,
			(session) => session.status === "idle" && session.turn === turnNumber,
			150_000,
		)
		const last = fakeOpenAI.requests.findLast((request) => request.lastUserText === prompt)
		return last?.toolOutputs ?? []
	}

	beforeAll(async () => {
		await waitForDocker()
		image = await Effect.runPromise(buildImage(IMAGE))
		const started = await startPiSessionStack()
		fakeOpenAI = started.fakeOpenAI
		baseUrl = started.worker.baseUrl
		stop = async () => {
			await started.worker.stop()
			await started.fakeOpenAI.close()
			await started.fakeGitHub.close()
		}
		agentId = started.agentId
		const environment = await helpers.createResource<{ readonly id: string }>("/v1/environments", {
			name: "Self-hosted",
			config: { type: "self_hosted" },
		})
		environmentId = environment.id
		const minted = await helpers.apiJson<{ readonly key: string }>(
			`/v1/environments/${environmentId}/runner_key`,
			{ method: "POST" },
		)
		if (minted.status !== 201) {
			throw new Error(`The runner key was not created: ${JSON.stringify(minted.body)}`)
		}
		key = minted.body.key
	}, 600_000)

	afterAll(async () => {
		runner?.kill("SIGKILL")
		const left = containers()
		if (left.length > 0) {
			spawnSync("docker", ["rm", "-f", ...left])
		}
		await stop?.()
	}, 60_000)

	it(
		"runs bash and file tools, replaces a removed machine, survives a runner crash and cleans up on Ctrl-C",
		{
			timeout: 600_000,
		},
		async () => {
			const crashing = startRunner()
			const session = await helpers.createSession()

			const first = await turn(session.id, 1, "Use the machine.", [
				{
					kind: "tool_call",
					name: "bash",
					arguments: { command: "echo self-hosted > /workspace/note.txt && uname -s" },
				},
				{ kind: "tool_call", name: "read", arguments: { path: "/workspace/note.txt" } },
				{
					kind: "tool_call",
					name: "write",
					arguments: { path: "/mnt/session/outputs/report.md", content: "from the runner" },
				},
			])
			expect(first.join("\n")).toContain("Linux")
			expect(first.join("\n")).toContain("self-hosted")
			expect(containers()).toHaveLength(1)

			spawnSync("docker", ["rm", "-f", ...containers()])
			const replaced = await turn(session.id, 2, "Check the machine.", [
				{ kind: "tool_call", name: "bash", arguments: { command: "echo still-here" } },
			])
			expect(replaced.join("\n")).toContain("machine was replaced")
			expect(replaced.join("\n")).toContain("still-here")

			const crashed = turn(session.id, 3, "Run a slow command.", [
				{ kind: "tool_call", name: "bash", arguments: { command: "sleep 60; echo late" } },
			])
			const deadline = Date.now() + 60_000
			while (!fakeOpenAI.requests.some((r) => r.lastUserText === "Run a slow command.")) {
				if (Date.now() > deadline) {
					throw new Error("The slow command was never asked for.")
				}
				await sleep(200)
			}
			await sleep(3000)
			crashing.kill("SIGKILL")
			await exited(crashing)
			const slow = await crashed
			expect(slow.join("\n")).not.toContain("late")

			const stopping = startRunner()
			const recovered = await turn(session.id, 4, "Try again.", [
				{ kind: "tool_call", name: "bash", arguments: { command: "echo recovered" } },
			])
			expect(recovered.join("\n")).toContain("recovered")

			stopping.kill("SIGINT")
			stopping.kill("SIGINT")
			expect(await exited(stopping)).toBe(0)
			expect(containers()).toEqual([])
			expect(runnerLogs.join("")).not.toContain(key)
		},
	)
})
