import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from "vitest"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { codingJourney } from "./CodingJourney.ts"
import { startPiSessionStack } from "./PiSessionStack.ts"
import { stripAnsi } from "./WorkerdStack.ts"

describe("coding through real clients and native Workers", () => {
	let installed: Awaited<ReturnType<typeof installCodingClients>>
	let stack: Awaited<ReturnType<typeof startPiSessionStack>> | undefined
	beforeAll(async () => {
		installed = await installCodingClients()
	}, 120_000)
	beforeEach(async () => {
		if (stack === undefined) {
			stack = await startPiSessionStack()
		}
	}, 240_000)
	const stopStack = async () => {
		if (stack === undefined) {
			return
		}
		const closing = stack
		stack = undefined
		await closing.worker.stop()
		await closing.fakeOpenAI.close()
		await closing.fakeGitHub.close()
	}
	afterAll(async () => {
		await stopStack()
		await installed?.close()
	}, 30_000)
	afterEach(async ({ task }) => {
		if (stack === undefined) {
			return
		}
		Object.assign(task.meta, {
			packages: installed?.evidence,
			candidateIntegrity: installed?.candidateIntegrity,
			workerLogs: stack.worker.logs.join("").slice(-30_000),
			workerLifecycle: stripAnsi(stack.worker.logs.join(""))
				.split("\n")
				.filter((line) =>
					/reload|changed|watch|ready at|\[(ApiWorker|PiHarnessWorker)\] (create|update)/iu.test(
						line,
					),
				)
				.slice(-100),
			modelRequests: stack.fakeOpenAI.requests.length,
		})
		if (task.result?.state !== "pass") {
			await stopStack()
		}
	}, 30_000)
	for (const surface of ["sdk", "cli", "yaml", "mcp"] as const) {
		it(
			`fixes and independently reruns a mounted project through ${surface}`,
			{
				timeout: 180_000,
				tags: [
					"acceptance",
					`coding-task-${surface}`,
					`file-mount-${surface}`,
					...(surface === "yaml" ? [] : [`output-history-${surface}`]),
				],
			},
			async ({ task, signal }) => {
				const phases: Array<{ phase: string; at: number }> = []
				Object.assign(task.meta, { phases })
				if (stack === undefined) {
					throw new Error("The native coding stack did not start")
				}
				const { worker, fakeOpenAI, agentId, environmentId } = stack
				const clients = await installed.connect(worker.baseUrl, agentId, environmentId, signal)
				const mcpUrl = stripAnsi(worker.logs.join("")).match(
					/\[McpWorker\] ready at (http:\/\/[^\s]+)/u,
				)?.[1]
				if (surface === "mcp" && mcpUrl === undefined) {
					throw new Error("MCP Worker did not announce its address")
				}
				const mcp =
					surface === "mcp"
						? await codingMcpClient(`${mcpUrl}/mcp`, worker.baseUrl, agentId, environmentId)
						: undefined
				try {
					const driver = surface === "mcp" ? mcp?.driver : clients[surface]
					if (driver === undefined) {
						throw new Error("Missing coding client")
					}
					await codingJourney({
						baseUrl: worker.baseUrl,
						agentId,
						environmentId,
						model: fakeOpenAI,
						driver,
						signal,
						progress: (phase) => {
							phases.push({ phase, at: Date.now() })
						},
					})
				} finally {
					await mcp?.close()
				}
			},
		)
	}
})
