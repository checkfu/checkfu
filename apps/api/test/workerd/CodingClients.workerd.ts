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
		stack = await startPiSessionStack()
	}, 240_000)
	afterAll(async () => {
		await installed?.close()
	}, 30_000)
	afterEach(async ({ task }) => {
		if (stack === undefined) {
			return
		}
		Object.assign(task.meta, {
			packages: installed?.evidence,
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
		await stack.worker.stop()
		await stack.fakeOpenAI.close()
		await stack.fakeGitHub.close()
		stack = undefined
	}, 30_000)
	for (const surface of ["sdk", "cli", "yaml", "mcp"] as const) {
		it(
			`fixes and independently reruns a mounted project through ${surface}`,
			{
				timeout: 180_000,
				tags: ["acceptance", `coding-task-${surface}`],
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
