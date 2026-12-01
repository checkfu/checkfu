import { once } from "node:events"
import { createInterface } from "node:readline"
import { accumulateSessionEvent } from "@checkfu/sdk"
import type { SessionMessagePreview } from "@checkfu/sdk"
import { SessionStreamEvent } from "@checkfu/sdk/Api"
import type { TestAutomationBody } from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { codingJourney } from "./CodingJourney.ts"
import type { CodingDriver } from "./CodingJourney.ts"
import { pinnedMountJourney } from "./PinnedMountJourney.ts"
import { mcpToolDiscoveryJourney } from "./McpToolDiscoveryJourney.ts"
import { automationBody, scheduledAutomationJourney } from "./ScheduledAutomationJourney.ts"
import { piSessionHelpers, startPiSessionStack } from "./PiSessionStack.ts"
import { sessionInterruptionJourney } from "./SessionInterruptionJourney.ts"
import { withStaticMcpConnection } from "./StaticMcpRevocationJourney.ts"
import { apiAt, stripAnsi } from "./WorkerdStack.ts"

const mcpAddress = (logs: ReadonlyArray<string>) =>
	stripAnsi(logs.join("")).match(/\[McpWorker\] ready at (http:\/\/[^\s]+)/u)?.[1]
const readStreamEvent = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.toCodecJson(SessionStreamEvent)),
)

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
	for (const surface of ["sdk", "cli", "yaml", "mcp"] as const) {
		it(
			`interrupts an in-flight turn and follows up in the same session through ${surface}`,
			{ timeout: 140_000, tags: ["acceptance", `session-interruption-${surface}`] },
			async ({ signal }) => {
				if (stack === undefined) {
					throw new Error("The native client stack did not start")
				}
				const { worker, fakeOpenAI, agentId, environmentId } = stack
				const interruptEvent = { events: [{ type: "user.interrupt" }] } as const
				const verify = async (
					driver: Pick<CodingDriver, "create" | "send">,
					interrupt: (id: string) => Promise<void>,
				) => {
					const { id } = await driver.create([])
					await sessionInterruptionJourney({
						baseUrl: worker.baseUrl,
						model: fakeOpenAI,
						sessionId: id,
						send: (text) => driver.send(id, text),
						interrupt: () => interrupt(id),
					})
				}
				if (surface === "mcp") {
					const address = mcpAddress(worker.logs)
					if (address === undefined) {
						throw new Error("MCP Worker did not announce its address")
					}
					const mcp = await codingMcpClient(
						`${address}/mcp`,
						worker.baseUrl,
						agentId,
						environmentId,
					)
					try {
						const events = await mcp.eventTools()
						await verify(mcp.driver, async (id) => {
							await events.sendEvents(id, interruptEvent)
						})
					} finally {
						await mcp.close()
					}
					return
				}
				const clients = await installed.connect(worker.baseUrl, agentId, environmentId, signal)
				await verify(clients[surface], async (id) => {
					if (surface === "cli") {
						await clients.interruptFromCli(id)
					} else {
						await clients.sendEvents(surface, id, interruptEvent)
					}
				})
			},
		)
		it(
			`stops an active session from calling a tool after revocation through ${surface}`,
			{ timeout: 120_000, tags: ["acceptance", `static-mcp-revocation-${surface}`] },
			async ({ signal }) => {
				if (stack === undefined) {
					throw new Error("The native coding stack did not start")
				}
				const { worker, environmentId } = stack
				await withStaticMcpConnection(stack, async ({ agent, vault, credential }, _, verify) => {
					const base = worker.baseUrl
					const bindings = {
						mcp_server_credentials: [{ mcp_server_name: "reading", credential_id: credential }],
					}
					if (surface === "mcp") {
						const mcpUrl = mcpAddress(worker.logs)
						if (mcpUrl === undefined) {
							throw new Error("MCP Worker did not announce its address")
						}
						const mcp = await codingMcpClient(`${mcpUrl}/mcp`, base, agent, environmentId, bindings)
						try {
							const session = await mcp.driver.create([])
							await verify({
								session: session.id,
								target: "credential",
								send: (prompt) => mcp.driver.send(session.id, prompt),
								archive: () => mcp.archiveMcpCredential(vault, credential),
							})
						} finally {
							await mcp.close()
						}
						return
					}
					const clients = await installed.connect(base, agent, environmentId, signal, bindings)
					const session = await clients[surface].create([])
					const target = surface === "cli" ? "credential" : "vault"
					await verify({
						session: session.id,
						target,
						send: (prompt) => clients[surface].send(session.id, prompt),
						archive: () => clients.archiveMcpAccess(surface, target, vault, credential),
					})
				})
			},
		)
		it(
			`discovers and calls an external MCP tool without exposing its credential through ${surface}`,
			{ timeout: 120_000, tags: ["acceptance", `agent-mcp-tools-${surface}`] },
			async ({ signal }) => {
				if (stack === undefined) {
					throw new Error("The native coding stack did not start")
				}
				const { worker, environmentId } = stack
				let management: Awaited<ReturnType<typeof codingMcpClient>> | undefined
				try {
					await mcpToolDiscoveryJourney(stack, async ({ agent, credential }) => {
						const bindings = {
							mcp_server_credentials: [{ mcp_server_name: "reading", credential_id: credential }],
						}
						if (surface === "mcp") {
							const address = mcpAddress(worker.logs)
							if (address === undefined) {
								throw new Error("MCP Worker did not announce its address")
							}
							management = await codingMcpClient(
								`${address}/mcp`,
								worker.baseUrl,
								agent,
								environmentId,
								bindings,
							)
							const driver = management.driver
							return { create: () => driver.create([]), send: driver.send }
						}
						const clients = await installed.connect(
							worker.baseUrl,
							agent,
							environmentId,
							signal,
							bindings,
						)
						const driver = clients[surface]
						return { create: () => driver.create([]), send: driver.send }
					})
				} finally {
					await management?.close()
				}
			},
		)
	}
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
				const mcpUrl = mcpAddress(worker.logs)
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
	for (const surface of ["sdk", "cli"] as const) {
		it(
			`receives tentative text before the reply is saved through the installed ${surface}`,
			{ timeout: 90_000, tags: ["acceptance", `live-reply-${surface}`] },
			async ({ signal }) => {
				if (stack === undefined) {
					throw new Error("The native client stack did not start")
				}
				const { worker, fakeOpenAI, agentId, environmentId } = stack
				const { listAllEvents, replyAfterTurn } = piSessionHelpers({
					baseUrl: () => worker.baseUrl,
					agentId: () => agentId,
					environmentId: () => environmentId,
				})
				const clients = await installed.connect(worker.baseUrl, agentId, environmentId, signal)
				const driver = clients[surface]
				const { id } = await driver.create([])
				const olderReply = "The two titles are saved."
				fakeOpenAI.setHandler(() => ({ kind: "reply", text: olderReply }))
				expect(await replyAfterTurn(id, "Save two books for tomorrow.", 1)).toBe(olderReply)
				const oldMessages = (await listAllEvents(id)).filter(({ type }) => type === "agent.message")

				const first = "The reading list"
				const reply = first + " is ready for tomorrow."
				const finish = Promise.withResolvers<void>()
				fakeOpenAI.setHandler(() => ({
					kind: "reply",
					text: reply,
					holdAfter: { splitAt: first.length, release: finish.promise },
				}))
				const child = clients.streamSession(surface, id)
				const closed = once(child, "close")
				void closed.catch(() => undefined)
				const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
				let previewDeadline: ReturnType<typeof setTimeout> | undefined
				let previewExpired = false
				try {
					let sent = false
					let preview: SessionMessagePreview | undefined
					let tentativeId: string | undefined
					let committedId: string | undefined
					for await (const line of lines) {
						const event = readStreamEvent(line)
						if (!sent) {
							if (event.type === "session.status_idle") {
								await driver.send(id, "Write a one-line update about that list.")
								previewDeadline = setTimeout(() => {
									previewExpired = true
									finish.resolve()
								}, 18_000)
								sent = true
							}
							continue
						}
						if (event.type === "event_start" || event.type === "event_delta") {
							preview = accumulateSessionEvent(preview, event)
							if (tentativeId === undefined && preview?.content[0]?.text === first) {
								expect(
									previewExpired,
									"The preview should arrive before the provider can finish",
								).toBe(false)
								clearTimeout(previewDeadline)
								expect(
									(await listAllEvents(id)).filter(({ type }) => type === "agent.message"),
								).toEqual(oldMessages)
								tentativeId = preview.id
								finish.resolve()
							}
						}
						if (event.type === "agent.message") {
							expect(
								tentativeId,
								"The client should receive a preview before the committed reply",
							).toBeDefined()
							expect(event.content).toEqual([{ type: "text", text: reply }])
							expect(event.id).toBe(tentativeId)
							committedId = event.id
						}
						if (event.type === "session.status_idle") {
							break
						}
					}
					expect(committedId).toBeDefined()
					const saved = await listAllEvents(id)
					expect(saved.some(({ type }) => type === "event_start" || type === "event_delta")).toBe(
						false,
					)
					const messages = saved.filter(({ type }) => type === "agent.message")
					expect(messages).toHaveLength(oldMessages.length + 1)
					expect(messages.find((event) => event.id === committedId)?.content).toEqual([
						{ type: "text", text: reply },
					])
				} finally {
					clearTimeout(previewDeadline)
					finish.resolve()
					lines.close()
					child.kill()
					await closed
				}
			},
		)
	}
	for (const surface of ["api", "sdk", "cli", "yaml", "mcp"] as const) {
		it(
			`uses a pinned artifact and skill and preserves both sources through ${surface}`,
			{
				timeout: 180_000,
				tags: ["acceptance", `artifact-mount-${surface}`, `skill-mount-${surface}`],
			},
			async ({ signal }) => {
				if (stack === undefined) {
					throw new Error("The native mount stack did not start")
				}
				const { worker, fakeOpenAI, agentId, environmentId } = stack
				if (surface === "api") {
					await pinnedMountJourney({
						baseUrl: worker.baseUrl,
						agentId,
						environmentId,
						model: fakeOpenAI,
						signal,
					})
					return
				}
				const clients = await installed.connect(worker.baseUrl, agentId, environmentId, signal)
				const mcpUrl = mcpAddress(worker.logs)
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
						throw new Error("Missing mount client")
					}
					await pinnedMountJourney({
						baseUrl: worker.baseUrl,
						agentId,
						environmentId,
						model: fakeOpenAI,
						driver,
						signal,
					})
				} finally {
					await mcp?.close()
				}
			},
		)
	}

	it(
		"applies and edits a scheduled project from YAML, then reruns its saved context through the installed CLI",
		{
			timeout: 240_000,
			tags: ["acceptance", "automation-schedule-cli-yaml", "automation-reuse-cli-yaml"],
		},
		async ({ signal }) => {
			if (stack === undefined) {
				throw new Error("The native automation stack did not start")
			}
			const { worker, fakeOpenAI, agentId, environmentId } = stack
			const client = await installed.connect(worker.baseUrl, agentId, environmentId, signal)
			let automation: Awaited<ReturnType<typeof client.applyAutomation>> | undefined
			await scheduledAutomationJourney({
				baseUrl: worker.baseUrl,
				environmentId,
				model: fakeOpenAI,
				workerLogs: worker.logs,
				driver: {
					upload: async (filename, text) =>
						(await client.cli.upload(filename, new TextEncoder().encode(text))).id,
					create: async (input) => {
						automation = await client.applyAutomation(automationBody(input))
						return automation.id
					},
					edit: async (id, _revision, change) => {
						if (automation === undefined || automation.id !== id) {
							throw new Error("The project did not create this automation")
						}
						await automation.updateContext(change)
					},
					run: (id) => {
						if (automation === undefined || automation.id !== id) {
							throw new Error("The project did not create this automation")
						}
						return automation.run()
					},
				},
			})
		},
	)
	for (const surface of ["sdk", "mcp"] as const) {
		it(
			`creates and reruns an automation with working schedule, mounts and tools through ${surface}`,
			{
				timeout: 240_000,
				tags: ["acceptance", `automation-schedule-${surface}`, `automation-reuse-${surface}`],
			},
			async ({ signal }) => {
				if (stack === undefined) {
					throw new Error("The native automation stack did not start")
				}
				const { worker, fakeOpenAI, agentId, environmentId } = stack
				const url = mcpAddress(worker.logs)
				if (surface === "mcp" && url === undefined) {
					throw new Error("MCP Worker did not announce its address")
				}
				const mcp =
					surface === "mcp"
						? await codingMcpClient(`${url}/mcp`, worker.baseUrl, agentId, environmentId)
						: undefined
				try {
					const driver =
						mcp?.schedule ??
						(await installed.connect(worker.baseUrl, agentId, environmentId, signal)).sdkSchedule
					await scheduledAutomationJourney({
						baseUrl: worker.baseUrl,
						environmentId,
						model: fakeOpenAI,
						workerLogs: worker.logs,
						driver,
					})
				} finally {
					await mcp?.close()
				}
			},
		)
	}
	for (const surface of ["sdk", "mcp", "cli", "yaml"] as const) {
		it(
			`previews, saves, runs and replays a graph through ${surface}`,
			{
				timeout: 120_000,
				tags: ["acceptance", `automation-workflow-${surface}`],
			},
			async ({ signal }) => {
				if (stack === undefined) {
					throw new Error("The native workflow stack did not start")
				}
				const { worker, agentId, environmentId } = stack
				const { apiJson } = apiAt(() => worker.baseUrl)
				const client = await installed.connect(worker.baseUrl, agentId, environmentId, signal)
				const url = mcpAddress(worker.logs)
				if (surface === "mcp" && url === undefined) {
					throw new Error("MCP Worker did not announce its address")
				}
				const mcp =
					surface === "mcp"
						? await codingMcpClient(`${url}/mcp`, worker.baseUrl, agentId, environmentId)
						: undefined
				try {
					const graph = {
						start: "gate",
						nodes: {
							gate: {
								type: "if",
								cases: [
									{
										when: { all: [{ value: "{{trigger.body.open}}", op: "equals", to: true }] },
										then: "done",
									},
								],
								else: null,
							},
							done: { type: "end", result: "Issue: {{trigger.body.title}}" },
						},
					} satisfies Pick<typeof TestAutomationBody.Encoded, "start" | "nodes">
					const input = { open: false, title: `Workflow ${surface}` }
					const preview = { ...graph, trigger: { body: { ...input, open: true } } }
					const transport = surface === "sdk" ? "sdk" : "cli"
					expect(
						await (mcp?.previewWorkflow(preview) ?? client.previewWorkflow(transport, preview)),
					).toMatchObject({
						verdict: "completed",
						result: `Issue: ${input.title}`,
						steps: [{ node: "gate", exit: "case_1" }, { node: "done" }],
					})
					const body = {
						...graph,
						name: input.title,
						agent: agentId,
						environment_id: environmentId,
						initial_events: [
							{
								type: "user.message" as const,
								content: [{ type: "text" as const, text: "Handle issue" }],
							},
						],
					}
					const id =
						surface === "yaml"
							? (await client.applyAutomation(body)).id
							: await (mcp?.createAutomation(body, crypto.randomUUID()) ??
									client.createAutomation(transport, body, crypto.randomUUID()))
					expect((await apiJson(`/v1/automations/${id}`)).body).toMatchObject(graph)
					const queued = await (mcp?.runWorkflow(id, input) ??
						client.runWorkflow(transport, id, input))
					const run = (id: string) => apiJson(`/v1/automation_runs/${id}`)
					await expect
						.poll(async () => (await run(queued.id)).body, { timeout: 30_000 })
						.toMatchObject({
							status: "skipped",
							steps: [{ node: "gate", exit: "else" }],
						})
					const key = crypto.randomUUID()
					const replay = () =>
						mcp?.replayWorkflow(queued.id, "done", key) ??
						client.replayWorkflow(transport, queued.id, "done", key)
					const repeated = await replay()
					expect(await replay()).toEqual(repeated)
					await expect
						.poll(async () => (await run(repeated.id)).body, { timeout: 30_000 })
						.toMatchObject({
							status: "succeeded",
							result: `Issue: ${input.title}`,
							rerun_of: queued.id,
							steps: [{ node: "done" }],
						})
				} finally {
					await mcp?.close()
				}
			},
		)
	}
})
