import { spawnSync } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { sandboxContainerImage } from "@checkfu/harnesses/container-image"
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { installCodingClients } from "./CodingClients.ts"
import { buildImage } from "./DockerSandboxPlatform.ts"
import { codexToolOutputs } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { adaptOpenAIToolCall } from "./HarnessProductMessages.ts"
import { piSessionHelpers, startPiSessionStack } from "./PiSessionStack.ts"
import { sleep, userMessage, waitForDocker } from "./WorkerdStack.ts"

const PREBUILT_SANDBOX_IMAGE = "checkfu-machines/sandbox:prebuilt"
const RUNNER_ID = `workerd-self-hosted-${randomUUID()}`

const resolveUnifiedSandboxImage = async (): Promise<string> => {
	const inspected = spawnSync("docker", ["image", "inspect", PREBUILT_SANDBOX_IMAGE], {
		stdio: "ignore",
	})
	if (inspected.status === 0) {
		return PREBUILT_SANDBOX_IMAGE
	}
	const { context, dockerfile } = sandboxContainerImage()
	return Effect.runPromise(buildImage(context, dockerfile))
}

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
	let installed: Awaited<ReturnType<typeof installCodingClients>>
	const runnerLogs: Array<string> = []

	const helpers = piSessionHelpers({
		baseUrl: () => baseUrl,
		agentId: () => agentId,
		environmentId: () => environmentId,
	})

	const startRunner = () => {
		const child = installed.startCli(
			[
				"--base-url",
				baseUrl,
				"runner",
				"--environment",
				environmentId,
				"--image",
				image,
				"--runner-id",
				RUNNER_ID,
			],
			{ CHECKFU_RUNNER_KEY: key },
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
		installed = await installCodingClients()
		image = await resolveUnifiedSandboxImage()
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
		const clients = await installed.connect(baseUrl, agentId, environmentId)
		const minted = await clients.createRunnerKey()
		if (minted.environment_id !== environmentId) {
			throw new Error("The installed CLI created a key for a different environment.")
		}
		key = minted.key
	}, 600_000)

	afterAll(async () => {
		runner?.kill("SIGKILL")
		const left = containers()
		if (left.length > 0) {
			spawnSync("docker", ["rm", "-f", ...left])
		}
		await stop?.()
		await installed?.close()
	}, 60_000)

	it(
		"runs bash and file tools through the installed CLI, recovers after a crash and cleans up on Ctrl-C",
		{
			timeout: 600_000,
			tags: ["acceptance"],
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
			await expect.poll(containers, { timeout: 90_000, interval: 250 }).toEqual([])
			const readSavedFiles = {
				kind: "tool_call",
				name: "bash",
				arguments: {
					command:
						"test ! -e /workspace/replacement-sentinel && cat /workspace/note.txt && cat /mnt/session/outputs/report.md",
				},
			} satisfies FakeOpenAIAction
			const saved = "self-hosted\nfrom the runner"
			expect(await turn(session.id, 2, "Wake the machine.", [readSavedFiles])).toEqual([saved])

			const runningMachines = containers()
			expect(runningMachines).toHaveLength(1)
			expect(spawnSync("docker", ["rm", "-f", ...runningMachines]).status).toBe(0)
			const replaced = await turn(session.id, 3, "Check the machine.", [
				{
					kind: "tool_call",
					name: "bash",
					arguments: { command: "touch /workspace/replacement-sentinel" },
				},
				readSavedFiles,
			])
			expect(replaced).toHaveLength(2)
			expect(replaced[0]).toContain("machine was replaced")
			expect(replaced[1]).toBe(saved)

			const crashed = turn(session.id, 4, "Run a slow command.", [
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
			const recovered = await turn(session.id, 5, "Try again.", [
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

	it(
		"runs a container harness (codex) on a self_hosted environment through checkfu runner",
		{
			timeout: 300_000,
			tags: ["acceptance"],
		},
		async () => {
			const activeRunner = startRunner()
			try {
				const codexAgent = await helpers.createResource<{ readonly id: string }>("/v1/agents", {
					name: "Self-hosted Codex",
					harness: "codex",
					model: "gpt-5.4",
				})
				const session = await helpers.createResource<{ readonly id: string }>("/v1/sessions", {
					agent: codexAgent.id,
					environment_id: environmentId,
				})
				const prompt = "Run a shell command through the self-hosted runner."
				fakeOpenAI.setHandler((request) => {
					const outputs = codexToolOutputs(request)
					if (outputs.length === 0) {
						const adapted = adaptOpenAIToolCall(
							request,
							"bash",
							{
								command:
									"echo self-hosted-codex > /workspace/codex.txt && cat /workspace/codex.txt && uname -s",
							},
							true,
							true,
						)
						if (adapted === undefined) {
							return { kind: "reply", text: "Missing native shell tool on codex." }
						}
						return {
							kind: "tool_call",
							name: adapted.tool,
							arguments: adapted.input,
							callId: "call_self_hosted_codex_1",
						}
					}
					return {
						kind: "reply",
						text: `Codex self-hosted verified: ${outputs.join(" | ")}`,
					}
				})
				const reply = await helpers.replyAfterTurn(session.id, prompt, 1)
				expect(reply).toContain("self-hosted-codex")
				expect(reply).toContain("Linux")
				const toolUses = (await helpers.listAllEvents(session.id)).filter(
					(event) => event.type === "agent.tool_use",
				)
				expect(toolUses.some((event) => event.tool_kind === "execute")).toBe(true)
			} finally {
				activeRunner.kill("SIGINT")
				activeRunner.kill("SIGINT")
				await exited(activeRunner)
				expect(containers()).toEqual([])
				expect(runnerLogs.join("")).not.toContain(key)
			}
		},
	)
})
