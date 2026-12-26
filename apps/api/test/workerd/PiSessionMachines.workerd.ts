import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Checkfu, accumulateSessionEvent } from "@checkfu/sdk"
import type { SessionMessagePreview } from "@checkfu/sdk"
import { MAX_WORKSPACE_RUNNING_SESSIONS } from "@checkfu/sdk/Limits"
import { DEFAULT_WORKSPACE_ID, MAX_MCP_SERVER_URL_LENGTH } from "@checkfu/sdk/Schemas"
import { NOT_RECORDED } from "@checkfu/pi/session-protocol"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { FakeGitHubServer } from "./FakeGitHubServer.ts"
import type { FakeOpenAIAction, FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { startScriptedMcpServer } from "./ScriptedMcpServer.ts"
import { toolUseOf, toolUseIdFromEvent } from "@checkfu/domain/Session"
import type { SessionResource } from "./WorkerdStack.ts"
import {
	TEST_API_KEY,
	TEST_GITHUB_TOKEN,
	AUTH_HEADERS,
	localR2,
	artifactBucketName,
	sha256,
	sleep,
	parseResponseJson,
	loggedAbout,
	stripAnsi,
	startAlchemyDev,
	limitedTo,
	runsScript,
	userMessage,
} from "./WorkerdStack.ts"
import {
	PI_WORKER_STARTUP_TIMEOUT_MS,
	historyMessages,
	piSessionHelpers,
	savedPaths,
	startPiSessionStack,
} from "./PiSessionStack.ts"
import { codingJourney } from "./CodingJourney.ts"
import { machineStartBudgets } from "./MachineStartBudget.ts"
import { scheduledAutomationJourney } from "./ScheduledAutomationJourney.ts"
import { sessionInterruptionJourney } from "./SessionInterruptionJourney.ts"
import { TEST_MODEL } from "./TestModel.ts"

const reach = (host: string) =>
	`curl -sS -m 20 --resolve ${host}:443:10.255.255.1 -w ' status=%{http_code}' https://${host}/api/ping`

const checkoutReport = (status: string, tree: string, files: string) =>
	`STATUS\n${status}TREE\n${tree.replaceAll(" ", "\n")}\nFILES\n${files.replaceAll(" ", "\n")}`

const countLogged = (logs: ReadonlyArray<string>) => (line: string) =>
	stripAnsi(logs.join("")).split(line).length - 1

describe("PiSession real Durable Object under workerd: restarts, outputs, machines and connections", () => {
	let fakeOpenAI: FakeOpenAIResponsesServer
	let fakeGitHub: FakeGitHubServer
	let baseUrl: string
	let stage: string
	let stopWorker: (() => Promise<void>) | undefined
	let haltWorker: (() => Promise<void>) | undefined
	let crashWorker: (() => Promise<void>) | undefined
	let workerLogs: ReadonlyArray<string> = []
	let workerStage: string
	let agentId: string
	let environmentId: string

	const onAcme = (...args: ReadonlyArray<string>) => fakeGitHub.git("acme/api", ...args).trim()

	const {
		apiFetch,
		apiJson,
		createResource,
		createSession,
		waitForSession,
		listAllEvents,
		storedMemories,
		replyAfterTurn,
		outputsAt,
		fileBytes,
		uploadFile,
	} = piSessionHelpers({
		baseUrl: () => baseUrl,
		agentId: () => agentId,
		environmentId: () => environmentId,
	})

	beforeAll(async () => {
		const started = await startPiSessionStack()
		fakeOpenAI = started.fakeOpenAI
		fakeGitHub = started.fakeGitHub
		baseUrl = started.worker.baseUrl
		stage = started.worker.stage
		stopWorker = started.worker.stop
		haltWorker = started.worker.halt
		crashWorker = started.worker.crash
		workerLogs = started.worker.logs
		workerStage = started.worker.stage
		agentId = started.agentId
		environmentId = started.environmentId
	}, 240_000)

	afterAll(async () => {
		await stopWorker?.()
		await fakeOpenAI?.close()
		await fakeGitHub?.close()
	}, 30_000)

	it(
		"interrupts an in-flight turn over HTTP and follows up in the same session",
		{ timeout: 140_000, tags: ["acceptance"] },
		async () => {
			const { id } = await createSession()
			await sessionInterruptionJourney({
				baseUrl,
				model: fakeOpenAI,
				sessionId: id,
				send: async (text) => {
					const reply = await apiJson(`/v1/sessions/${id}/events`, {
						method: "POST",
						body: { events: [userMessage(text)] },
					})
					expect(reply.status, JSON.stringify(reply.body)).toBe(200)
				},
				interrupt: async () => {
					const reply = await apiJson(`/v1/sessions/${id}/events`, {
						method: "POST",
						body: { events: [{ type: "user.interrupt" }] },
					})
					expect(reply.status, JSON.stringify(reply.body)).toBe(200)
				},
			})
		},
	)

	it("reopens Agent and Session history and keyed seeded receipts in the same native deployment", async () => {
		const source = await apiJson<{ readonly model: { readonly id: string } }>(
			`/v1/agents/${agentId}`,
		)
		expect(source.status).toBe(200)
		const firstPrompt = "Use the original history instructions."
		const nextPrompt = "Use the revised history instructions."
		const agent = await createResource<{ readonly id: string; readonly version: number }>(
			"/v1/agents",
			{
				name: "Durable history",
				model: source.body.model,
				system: firstPrompt,
			},
		)
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agent.id,
			environment_id: environmentId,
		})
		fakeOpenAI.setHandler((request) => ({
			kind: "reply",
			text: `Reply to ${request.lastUserText}`,
		}))
		const send = async (text: string, turn: number) => {
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(text)] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(
				session.id,
				(resource) => resource.status === "idle" && resource.turn === turn,
			)
		}
		const assertListed = async (kind: "agents" | "sessions", id: string) => {
			const listed = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				`/v1/${kind}?limit=100`,
			)
			expect(listed.status).toBe(200)
			expect(listed.body.data.map((item) => item.id)).toContain(id)
		}
		await send("Keep this event.", 1)
		const history = await listAllEvents(session.id)
		expect(historyMessages(history)).toEqual([
			{ type: "user.message", content: [{ type: "text", text: "Keep this event." }] },
			{ type: "agent.message", content: [{ type: "text", text: "Reply to Keep this event." }] },
		])
		const advanced = await apiJson(`/v1/agents/${agent.id}`, {
			method: "POST",
			body: { version: agent.version, system: nextPrompt },
		})
		expect(advanced.status).toBe(200)
		expect(advanced.body).toMatchObject({ version: agent.version + 1, system: nextPrompt })

		const createdAgent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Seeded receipt owner",
			model: TEST_MODEL,
		})
		const fileResponse = await uploadFile(
			"filename=seeded.txt",
			new TextEncoder().encode("Seeded attachment."),
		)
		expect(fileResponse.status).toBe(201)
		const file = (await fileResponse.json()) as { readonly id: string }
		const initialEvents = [
			{
				type: "user.message",
				content: [
					{ type: "text", text: "First" },
					{ type: "text", text: "second" },
				],
			},
			userMessage("Third"),
		]
		const prepare = async (mounted: boolean) => {
			const resources = mounted
				? [{ type: "file", file_id: file.id, mount_path: "/data/seeded.txt" }]
				: []
			const body = {
				agent: createdAgent.id,
				environment_id: environmentId,
				resources,
				initial_events: initialEvents,
			}
			const create = (initial_events = initialEvents) =>
				apiJson<{ readonly id: string }>("/v1/sessions", {
					method: "POST",
					headers: {
						"idempotency-key": `seeded-${createdAgent.id}-${mounted}`,
						connection: "close",
					},
					body: { ...body, initial_events },
				})
			const committed = await create()
			expect([201, 202]).toContain(committed.status)
			const id = committed.body.id
			const settled = await waitForSession(id, (item) => item.status === "idle" && item.turn === 1)
			expect(settled).toMatchObject({
				resources: mounted
					? [{ type: "file", file_id: file.id, mount_path: "/mnt/session/uploads/data/seeded.txt" }]
					: [],
			})
			const history = await listAllEvents(id)
			expect(
				history.filter(({ type }) => type === "user.message").map(({ content }) => content),
			).toEqual(initialEvents.map(({ content }) => content))
			expect(history.filter(({ type }) => type === "session.status_running")).toHaveLength(1)
			return { create, id, history }
		}
		const seededSessions = [await prepare(false), await prepare(true)]
		expect(seededSessions[0]?.id).not.toBe(seededSessions[1]?.id)
		const archive = await apiJson(`/v1/agents/${createdAgent.id}/archive`, { method: "POST" })
		expect([200, 202]).toContain(archive.status)
		const seededRequestCount = fakeOpenAI.requests.length

		await haltWorker?.()
		const worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, stage, {
			startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
		})
		baseUrl = worker.baseUrl
		stopWorker = worker.stop
		haltWorker = worker.halt
		crashWorker = worker.crash
		workerLogs = worker.logs
		for (const { create, id, history } of seededSessions) {
			const replay = await create()
			expect([201, 202]).toContain(replay.status)
			expect(replay.body.id).toBe(id)
			const changed = await create([userMessage("First\nsecond"), userMessage("Third")])
			expect(changed.status).toBe(409)
			expect(await listAllEvents(id)).toEqual(history)
		}
		expect(fakeOpenAI.requests).toHaveLength(seededRequestCount)

		const reopened = await apiJson(`/v1/agents/${agent.id}`)
		expect(reopened.status).toBe(200)
		expect(reopened.body).toMatchObject({
			id: agent.id,
			version: agent.version + 1,
			system: nextPrompt,
		})
		const original = await apiJson(`/v1/agents/${agent.id}?version=${agent.version}`)
		expect(original.status).toBe(200)
		expect(original.body).toMatchObject({
			id: agent.id,
			version: agent.version,
			system: firstPrompt,
		})
		await waitForSession(
			session.id,
			(resource) => resource.status === "idle" && resource.turn === 1,
		)
		const reopenedSession = await apiJson(`/v1/sessions/${session.id}`)
		expect(reopenedSession.status).toBe(200)
		expect(reopenedSession.body).toMatchObject({
			id: session.id,
			agent: { id: agent.id, version: agent.version, system: firstPrompt },
		})
		await assertListed("agents", agent.id)
		await assertListed("sessions", session.id)
		expect(await listAllEvents(session.id)).toEqual(history)
		const requestOffset = fakeOpenAI.requests.length
		await send("Add the next event.", 2)
		const resumed = fakeOpenAI.requests
			.slice(requestOffset)
			.find((request) => request.lastUserText === "Add the next event.")
		const instructions = resumed?.messages
			.filter((message) => message.role === "system" || message.role === "developer")
			.map((message) => message.text)
			.join("\n")
		expect(instructions).toContain(firstPrompt)
		expect(instructions).not.toContain(nextPrompt)
		const extended = await listAllEvents(session.id)
		expect(extended.slice(0, history.length)).toEqual(history)
		expect(historyMessages(extended.slice(history.length))).toEqual([
			{ type: "user.message", content: [{ type: "text", text: "Add the next event." }] },
			{ type: "agent.message", content: [{ type: "text", text: "Reply to Add the next event." }] },
		])
	}, 240_000)

	it.each(["crash", "halt"] as const)(
		"records the next model request after the host stops (%s) while a command runs, and ends the turn",
		{ timeout: 300_000 },
		async (stop) => {
			const session = await createSession()
			const prompt = "Run the slow command across the restart."
			fakeOpenAI.setHandler((req) =>
				req.lastUserText !== prompt
					? { kind: "reply", text: "unexpected" }
					: req.toolOutputs.length === 0
						? { kind: "tool_call", name: "bash", arguments: { command: "sleep 90; echo slept" } }
						: { kind: "reply", text: "Finished after the restart." },
			)
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(prompt)] },
			})
			expect(sent.status).toBe(200)
			await expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).some(({ type }) => type === "agent.tool_use"),
					{ timeout: 120_000, interval: 500 },
				)
				.toBe(true)
			await sleep(5000)

			await (stop === "crash" ? crashWorker : haltWorker)?.()
			const worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, stage, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
			})
			baseUrl = worker.baseUrl
			stopWorker = worker.stop
			haltWorker = worker.halt
			crashWorker = worker.crash
			workerLogs = worker.logs

			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 200_000)
			const events = await listAllEvents(session.id)
			expect(
				events.flatMap((event) =>
					event.type === "session.error" || event.type === "session.status_idle"
						? [JSON.stringify(event)]
						: [],
				),
			).toEqual([expect.stringContaining('"end_turn"')])
			const answered = fakeOpenAI.requests.findLast((request) => request.lastUserText === prompt)
			expect(answered?.toolOutputs.join(" ")).not.toContain("slept")
		},
	)

	it(
		"retains committed Memory files after an interrupted Pi turn and mounts them on the next turn",
		{ tags: ["acceptance"], timeout: 240_000 },
		async () => {
			const store = await createResource<{ readonly id: string }>("/v1/memory_stores", {
				name: "Journal",
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
				resources: [{ type: "memory_store", memory_store_id: store.id }],
			})
			const prompt = "Keep a journal across the restart."
			const followUp = "Read the old journal entry and write a new one after the restart."
			const steps: ReadonlyArray<FakeOpenAIAction> = [
				{ kind: "tool_call", name: "read", arguments: { path: "/mnt/memory/journal/before.md" } },
				{
					kind: "tool_call",
					name: "write",
					arguments: { path: "/mnt/memory/journal/after.md", content: "Written after." },
				},
			]
			const matchingRequests = (text: string) =>
				fakeOpenAI.requests.filter((request) => request.lastUserText === text)
			fakeOpenAI.setHandler((req) => {
				if (req.lastUserText === followUp) {
					return (
						steps[req.toolOutputs.length] ?? {
							kind: "reply",
							text: `Done: ${req.toolOutputs.join(" | ")}`,
						}
					)
				}
				if (req.lastUserText !== prompt) {
					return { kind: "reply", text: "unexpected" }
				}
				if (req.toolOutputs.length > 0) {
					return { kind: "hold" }
				}
				return {
					kind: "tool_call",
					name: "write",
					arguments: { path: "/mnt/memory/journal/before.md", content: "Written before." },
				}
			})

			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }] },
			})
			expect(sent.status).toBe(200)
			const held = await fakeOpenAI.waitForRequest(
				(req) => req.lastUserText === prompt && req.toolOutputs.length === 1,
				30_000,
			)
			expect(matchingRequests(prompt)).toHaveLength(2)
			expect(await storedMemories(store.id)).toEqual({ "/before.md": "Written before." })

			await crashWorker?.()
			await expect.poll(held.aborted, { timeout: 15_000 }).toBe(true)
			const worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, stage, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
			})
			baseUrl = worker.baseUrl
			stopWorker = worker.stop
			haltWorker = worker.halt
			crashWorker = worker.crash
			workerLogs = worker.logs

			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 120_000)
			await expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).findLast(
							({ type }) => type === "session.status_idle",
						),
					{ timeout: 20_000 },
				)
				.toMatchObject({ turn: 1, stop_reason: { type: "interrupted" } })
			expect(matchingRequests(prompt)).toHaveLength(2)
			expect(await storedMemories(store.id)).toEqual({ "/before.md": "Written before." })

			const sentAgain = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(followUp)] },
			})
			expect(sentAgain.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2, 120_000)
			const retainedMemory: unknown = expect.stringContaining("Written before.")
			await expect
				.poll(
					async () => {
						const events = await listAllEvents(session.id)
						const continuation = matchingRequests(followUp)
						return {
							terminal: events.findLast(({ type }) => type === "session.status_idle"),
							reply: events.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text,
							originalRequests: matchingRequests(prompt).length,
							followUpRequests: continuation.length,
							followUpToolOutput: continuation.at(-1)?.toolOutputs.join(" "),
						}
					},
					{ timeout: 20_000 },
				)
				.toMatchObject({
					terminal: { turn: 2, stop_reason: { type: "end_turn" } },
					reply: retainedMemory,
					originalRequests: 2,
					followUpRequests: 3,
					followUpToolOutput: retainedMemory,
				})
			expect(await storedMemories(store.id)).toEqual({
				"/after.md": "Written after.",
				"/before.md": "Written before.",
			})
		},
	)

	it("lets the model save a directory as an artifact, and add a version when the files change", async () => {
		const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
			Object.entries({
				"Build the report.": [
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/site/index.html", content: "<h1>Q3</h1>" },
					},
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/site/assets/app.js", content: "start()" },
					},
					{
						kind: "tool_call",
						name: "save_artifact",
						arguments: { name: "Q3 report", directory: "/workspace/site" },
					},
				],
				"Save it again.": [
					{
						kind: "tool_call",
						name: "save_artifact",
						arguments: { name: "Q3 report", directory: "/workspace/site" },
					},
				],
				"Correct the title.": [
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/site/index.html", content: "<h1>Q3, corrected</h1>" },
					},
					{
						kind: "tool_call",
						name: "save_artifact",
						arguments: { name: "Q3 report", directory: "/workspace/site" },
					},
				],
				"Save nothing.": [
					{
						kind: "tool_call",
						name: "save_artifact",
						arguments: { name: "Empty", directory: "/workspace/nowhere" },
					},
				],
			}),
		)
		fakeOpenAI.setHandler(
			(req) =>
				steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
					kind: "reply",
					text: `Done: ${req.toolOutputs.at(-1) ?? ""}`,
				},
		)
		const session = await createSession()
		const saved = await replyAfterTurn(session.id, "Build the report.", 1)
		const artifactId = /art_[0-9a-f]{32}/u.exec(saved)?.[0] ?? ""
		expect(saved).toContain(`Saved "Q3 report" as artifact ${artifactId}, version 1, with 2 files.`)
		const artifact = await apiJson<{
			readonly name: string
			readonly version: number
			readonly files: ReadonlyArray<{ readonly path: string }>
		}>(`/v1/artifacts/${artifactId}`)
		expect(artifact.status).toBe(200)
		expect(artifact.body).toMatchObject({
			name: "Q3 report",
			version: 1,
			files: [{ path: "assets/app.js" }, { path: "index.html" }],
		})
		const page = await apiFetch(`/v1/artifacts/${artifactId}/versions/1/content?file=index.html`)
		expect(await page.text()).toBe("<h1>Q3</h1>")

		expect(await replyAfterTurn(session.id, "Save it again.", 2)).toContain(
			`"Q3 report" is unchanged: artifact ${artifactId} is still at version 1`,
		)
		expect(await replyAfterTurn(session.id, "Correct the title.", 3)).toContain(
			`as artifact ${artifactId}, version 2, with 2 files.`,
		)
		const corrected = await apiFetch(
			`/v1/artifacts/${artifactId}/versions/2/content?file=index.html`,
		)
		expect(await corrected.text()).toBe("<h1>Q3, corrected</h1>")
		expect(await replyAfterTurn(session.id, "Save nothing.", 4)).toMatch(
			/\/workspace\/nowhere (?:is not a directory|holds no files)\./u,
		)
	}, 240_000)

	const uploadText = async (filename: string, text: string) => {
		const response = await uploadFile(`filename=${filename}`, new TextEncoder().encode(text))
		expect(response.status, await response.clone().text()).toBe(201)
		return (await response.json()) as { readonly id: string }
	}

	it(
		"fixes and independently executes a mounted coding task, then retains the original outputs after a follow-up",
		{ timeout: 180_000, tags: ["acceptance"] },
		async () => codingJourney({ baseUrl, agentId, environmentId, model: fakeOpenAI }),
	)

	it(
		"fires a scheduled automation and reuses its saved context in a distinct later run",
		{
			timeout: 180_000,
			tags: ["acceptance"],
		},
		async () =>
			scheduledAutomationJourney({ baseUrl, environmentId, model: fakeOpenAI, workerLogs }),
	)

	it(
		"places uploaded files in the uploads directory, where the model can read them and cannot change them",
		{ timeout: 180_000, tags: ["acceptance"] },
		async () => {
			const sales = await uploadText("sales.csv", "region,total\nEMEA,4217\n")
			const notes = await uploadText("notes.md", "Totals are in thousands.")
			const tooLarge = await uploadText("too-large.txt", "x".repeat(1024 * 1024 + 1))
			const renamable = await uploadText("renamable.md", "Portable workspace contents.")
			const longName = `${"界".repeat(90)}.md`
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
				resources: [
					{ type: "file", file_id: sales.id, mount_path: "/data/q3.csv" },
					{ type: "file", file_id: notes.id },
					{ type: "file", file_id: renamable.id, mount_path: longName },
					{ type: "file", file_id: tooLarge.id },
				],
			})
			const uploads = "/mnt/session/uploads"
			const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
				Object.entries({
					"What did EMEA sell?": [
						{ kind: "tool_call", name: "read", arguments: { path: `${uploads}/data/q3.csv` } },
					],
					"Fix the total.": [
						{
							kind: "tool_call",
							name: "write",
							arguments: { path: `${uploads}/data/q3.csv`, content: "EMEA,0" },
						},
						{ kind: "tool_call", name: "read", arguments: { path: `${uploads}/data/q3.csv` } },
						{ kind: "tool_call", name: "read", arguments: { path: `${uploads}/notes.md` } },
					],
					"What is there?": [
						{ kind: "tool_call", name: "find", arguments: { pattern: "**/*", path: uploads } },
					],
					"Use the file with the long name in Linux.": [
						{
							kind: "tool_call",
							name: "copy_file",
							arguments: { source: `${uploads}/too-large.txt`, path: "/workspace/too-large.txt" },
						},
						{
							kind: "tool_call",
							name: "copy_file",
							arguments: { source: `${uploads}/${longName}`, path: "/workspace/renamed.md" },
						},
						{
							kind: "tool_call",
							name: "bash",
							arguments: {
								command: "test ! -e /workspace/too-large.txt && cat /workspace/renamed.md",
							},
						},
					],
				}),
			)
			fakeOpenAI.setHandler(
				(req) =>
					steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
						kind: "reply",
						text: `Done: ${req.toolOutputs.join(" | ")}`,
					},
			)
			const startCount = fakeOpenAI.requests.length

			expect(await replyAfterTurn(session.id, "What did EMEA sell?", 1)).toContain("EMEA,4217")
			const refused = await replyAfterTurn(session.id, "Fix the total.", 2)
			expect(refused).toContain(`read-only mount at ${uploads}: cannot modify`)
			expect(refused).toContain("EMEA,4217")
			expect(refused).toContain("Totals are in thousands.")
			const found = await replyAfterTurn(session.id, "What is there?", 3)
			expect(found).toContain("data/q3.csv")
			expect(found).toContain("notes.md")
			const copied = await replyAfterTurn(
				session.id,
				"Use the file with the long name in Linux.",
				4,
			)
			expect(copied).toContain("The source must be at most 1048576 bytes")
			expect(copied).toContain("Portable workspace contents.")

			const systemText = fakeOpenAI.requests[startCount]?.messages
				.filter((message) => message.role === "system" || message.role === "developer")
				.map((message) => message.text)
				.join("\n")
			expect(systemText).toContain(`- ${uploads}/data/q3.csv (23 bytes)`)
			expect(systemText).toContain(`- ${uploads}/notes.md (24 bytes)`)
		},
	)

	it(
		"mounts an artifact version as read-only files the model can read and cannot change",
		{ timeout: 180_000, tags: ["acceptance"] },
		async () => {
			const longFile = `${"🙂".repeat(500)}/pixel.bin`
			const artifact = await createResource<{ readonly id: string }>("/v1/artifacts", {
				name: "Q3 Data",
				files: [
					{ path: "sales.csv", content: "region,total\nEMEA,4217\n" },
					{ path: "img/pixel.bin", content: "AAEC/w==", encoding: "base64" },
					{ path: longFile, content: "AAEC/w==", encoding: "base64" },
				],
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
				resources: [{ type: "artifact", artifact_id: artifact.id }],
			})
			const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
				Object.entries({
					"What did EMEA sell?": [
						{
							kind: "tool_call",
							name: "read",
							arguments: { path: "/mnt/artifacts/q3-data/sales.csv" },
						},
					],
					"Fix the total.": [
						{
							kind: "tool_call",
							name: "write",
							arguments: { path: "/mnt/artifacts/q3-data/sales.csv", content: "EMEA,0" },
						},
						{
							kind: "tool_call",
							name: "read",
							arguments: { path: "/mnt/artifacts/q3-data/sales.csv" },
						},
					],
					"What else is there?": [
						{
							kind: "tool_call",
							name: "find",
							arguments: { pattern: "**/*.bin", path: "/mnt/artifacts/q3-data" },
						},
					],
					"Read the pixel in Linux.": [
						{ kind: "tool_call", name: "bash", arguments: { command: "true" } },
						{
							kind: "tool_call",
							name: "copy_file",
							arguments: {
								source: `/mnt/artifacts/q3-data/${longFile}`,
								path: "/workspace/pixel.bin",
							},
						},
						{
							kind: "tool_call",
							name: "bash",
							arguments: { command: "base64 /workspace/pixel.bin" },
						},
					],
				}),
			)
			fakeOpenAI.setHandler(
				(req) =>
					steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
						kind: "reply",
						text: `Done: ${req.toolOutputs.join(" | ")}`,
					},
			)
			const startCount = fakeOpenAI.requests.length

			expect(await replyAfterTurn(session.id, "What did EMEA sell?", 1)).toContain("EMEA,4217")
			const refused = await replyAfterTurn(session.id, "Fix the total.", 2)
			expect(refused).toContain("read-only mount at /mnt/artifacts: cannot modify")
			expect(refused).toContain("EMEA,4217")
			expect(await replyAfterTurn(session.id, "What else is there?", 3)).toContain("img/pixel.bin")
			expect(await replyAfterTurn(session.id, "Read the pixel in Linux.", 4)).toContain("AAEC/w==")

			const systemText = fakeOpenAI.requests[startCount]?.messages
				.filter((message) => message.role === "system" || message.role === "developer")
				.map((message) => message.text)
				.join("\n")
			expect(systemText).toContain("- /mnt/artifacts/q3-data: Q3 Data (version 1)")
		},
	)

	it(
		"mounts a skill the model is told about and reads with its file tools",
		{ timeout: 180_000, tags: ["acceptance"] },
		async () => {
			const skillText =
				"---\nname: release-notes\ndescription: Write release notes. Use when asked to summarise a release.\n---\nAlways open with the word ZANZIBAR.\n"
			const artifact = await createResource<{ readonly id: string }>("/v1/artifacts", {
				name: "Release skill",
				files: [
					{ path: "SKILL.md", content: skillText },
					{ path: "templates/notes.md", content: "## What changed\n" },
				],
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
				resources: [{ type: "skill", artifact_id: artifact.id }],
			})
			const paths = [
				"/mnt/skills/release-notes/SKILL.md",
				"/mnt/skills/release-notes/templates/notes.md",
			]
			fakeOpenAI.setHandler((req) => {
				const path = paths[req.toolOutputs.length]
				return path === undefined
					? { kind: "reply", text: `Done: ${req.toolOutputs.join(" | ")}` }
					: { kind: "tool_call", name: "read", arguments: { path } }
			})
			const startCount = fakeOpenAI.requests.length
			for (const [index, prompt] of ["Summarise the release.", "Read the skill again."].entries()) {
				const reply = await replyAfterTurn(session.id, prompt, index + 1)
				expect(reply).toContain("Always open with the word ZANZIBAR.")
				expect(reply).toContain("## What changed")
			}
			const events = await listAllEvents(session.id)
			expect(
				events.filter((event) => event.type === "agent.tool_use").map((event) => event.input),
			).toEqual([...paths, ...paths].map((path) => ({ path })))
			const results = events.filter((event) => event.type === "agent.tool_result")
			expect(results).toHaveLength(4)
			expect(results.every((event) => event.is_error === false)).toBe(true)
			const systemText = fakeOpenAI.requests[startCount]?.messages
				.filter((message) => message.role === "system" || message.role === "developer")
				.map((message) => message.text)
				.join("\n")
			expect(systemText).toContain(
				"- /mnt/skills/release-notes/SKILL.md: release-notes. Write release notes. Use when asked to summarise a release.",
			)
			const copy: ReadonlyArray<FakeOpenAIAction> = [
				{
					kind: "tool_call",
					name: "copy_file",
					arguments: {
						source: "/mnt/skills/release-notes/templates/notes.md",
						path: "/workspace/notes.md",
					},
				},
				{ kind: "tool_call", name: "bash", arguments: { command: "cat /workspace/notes.md" } },
			]
			fakeOpenAI.setHandler(
				(req) =>
					copy[req.toolOutputs.length] ?? { kind: "reply", text: req.toolOutputs.join(" | ") },
			)
			expect(await replyAfterTurn(session.id, "Use the template in Linux.", 3)).toContain(
				"## What changed",
			)
		},
	)

	it("readies environment services before bash, reports failures and restarts a crashed service", async () => {
		const environment = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Services",
			config: {
				type: "cloud",
				setup: {
					script: "mkdir -p /home/agent/services && echo restored >/home/agent/services/layer",
				},
				services: [
					{
						name: "port",
						command: "python3 -m http.server 8032 --bind 127.0.0.1",
						cwd: "/home/agent/services",
						ready: { tcp_port: 8032, timeout_seconds: 10 },
						restart: "always",
					},
					{
						name: "worker",
						command:
							'if [ ! -f /tmp/once ]; then touch /tmp/once; exit 2; fi; echo "$MODE $(whoami)" > /tmp/ready; sleep 300',
						env: { MODE: "running" },
						ready: { command: "test -s /tmp/ready", timeout_seconds: 10 },
						restart: "on_failure",
					},
					{
						name: "broken",
						command: "echo unhealthy; sleep 300",
						ready: { command: "false", timeout_seconds: 1 },
						restart: "never",
					},
				],
			},
		})
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? {
						kind: "tool_call",
						name: "bash",
						arguments: { command: "curl -fsS http://127.0.0.1:8032/layer && cat /tmp/ready" },
					}
				: req.toolOutputs.length === 1
					? { kind: "tool_call", name: "process_list", arguments: {} }
					: { kind: "reply", text: req.toolOutputs.join("\n") },
		)
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environment.id,
		})
		const text = await replyAfterTurn(session.id, "Start services.", 1)
		expect(text).toContain("restored")
		expect(text).toContain("running agent")
		expect(text).toContain("broken")
		expect(text).toContain("unhealthy")
		const response = await apiJson<SessionResource>(`/v1/sessions/${session.id}`)
		expect(response.body).toMatchObject({
			services: [
				{ name: "port", state: "ready" },
				{ name: "worker", state: "ready", restarts: 1 },
				{ name: "broken", state: "failed" },
			],
		})
		const cleared = await apiJson(`/v1/environments/${environment.id}`, {
			method: "POST",
			body: { config: { services: [] } },
		})
		expect(cleared.status).toBe(200)
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? {
						kind: "tool_call",
						name: "bash",
						arguments: { command: "curl -fsS http://127.0.0.1:8032/layer || echo stopped" },
					}
				: { kind: "reply", text: req.toolOutputs.join("\n") },
		)
		expect(await replyAfterTurn(session.id, "Check the port.", 2)).toContain("stopped")
		expect((await apiJson<SessionResource>(`/v1/sessions/${session.id}`)).body).not.toHaveProperty(
			"services",
		)
	}, 180_000)

	it("writes the environment's files, runs its setup steps with their variables, and sets its variables for the agent's commands", async () => {
		const environment = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "With variables",
			config: {
				type: "cloud",
				networking: { type: "unrestricted" },
				env: { APP_REGION: "eu-west" },
				files: [{ path: "/home/agent/region/prefix", content: "zone " }],
				setup: {
					steps: [
						{ command: "mkdir -p /home/agent/region" },
						{
							command: 'printf "%s%s-%s" "$(cat prefix)" "$APP_REGION" "$ZONE" > region',
							cwd: "/home/agent/region",
							env: { ZONE: "b" },
						},
					],
				},
			},
		})
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? {
						kind: "tool_call",
						name: "bash",
						arguments: {
							command: 'printf "%s %s" "$(cat /home/agent/region/region)" "$APP_REGION"',
						},
					}
				: { kind: "reply", text: `Region: ${req.toolOutputs[0] ?? ""}` },
		)
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environment.id,
		})
		expect(await replyAfterTurn(session.id, "Where are we?", 1)).toContain("zone eu-west-b eu-west")
	}, 300_000)

	it.each(["patch", "pr"])(
		"delivers a coding task mailbox on the mounted branch in %s mode",
		async (mode) => {
			fakeOpenAI.setHandler((req) =>
				req.toolOutputs.length === 0
					? {
							kind: "tool_call",
							name: "bash",
							arguments: {
								cwd: "/workspace/repository",
								command:
									"set -e; echo change > task.txt; git add task.txt; git commit -qm 'Task change'; git branch --show-current" +
									(mode === "pr"
										? '; git push -q origin HEAD && gh api repos/acme/api/pulls -f title=Change -f base=main -f head="$(git branch --show-current)" --jq .html_url'
										: ""),
							},
						}
					: { kind: "reply", text: "Tests: passed\n" + req.toolOutputs[0] },
			)
			const task = await createResource<{ id: string; branch: string }>("/v1/coding_tasks", {
				agent: agentId,
				environment_id: environmentId,
				task: "Add task.txt",
				repository: "https://github.com/acme/api",
				credential: TEST_GITHUB_TOKEN,
				mode,
				budget_micro_usd: 1_000_000,
			})
			await waitForSession(task.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
			const savedOutputs = await outputsAt(task.id, 1)
			expect(savedOutputs.files, JSON.stringify(savedOutputs)).toHaveLength(2)
			const path = "/v1/coding_tasks/" + task.id
			const status = await apiJson<{ summary: string; base: string; head: string }>(path)
			expect(status.body.summary).toContain(task.branch)
			expect(status.body.base).toMatch(/^[0-9a-f]{40}$/u)
			expect(status.body.head).toMatch(/^[0-9a-f]{40}$/u)
			expect(status.body).toMatchObject({
				status: "completed",
				artifacts: "available",
				branch: task.branch,
				tests_passed: true,
				pr_url: mode === "pr" ? "https://github.com/acme/api/pull/17" : null,
			})
			if (mode === "pr") {
				expect(fakeGitHub.git("acme/api", "rev-parse", task.branch).trim()).toBe(status.body.head)
			}
			const saved = await apiJson<{ data: Array<{ id: string }> }>(path + "/artifacts?kind=patch")
			expect((await fileBytes(saved.body.data[0]?.id ?? "")).toString()).toContain(
				"Subject: [PATCH] Task change",
			)
		},
		300_000,
	)

	it("starts a second coding task from the saved clone without carrying over edits or cloning again", async () => {
		const source = {
			agent: agentId,
			environment_id: environmentId,
			task: "Work on an isolated branch",
			repository: "https://github.com/acme/api",
			credential: TEST_GITHUB_TOKEN,
			mode: "patch",
			budget_micro_usd: 1_000_000,
		}
		type Task = { id: string; branch: string }
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? {
						kind: "tool_call",
						name: "bash",
						arguments: {
							cwd: "/workspace/repository",
							command:
								"set -e; test ! -e other.txt; echo private > other.txt; git add other.txt; git commit -qm isolated; git branch --show-current",
						},
					}
				: { kind: "reply", text: req.toolOutputs[0] ?? "No result" },
		)
		const first = await createResource<Task>("/v1/coding_tasks", source)
		await waitForSession(first.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
		expect((await outputsAt(first.id, 1)).files).toHaveLength(2)
		const before = fakeGitHub.requests.length
		const second = await createResource<Task>("/v1/coding_tasks", {
			...source,
			source_task: first.id,
		})
		expect(second.branch).not.toBe(first.branch)
		await waitForSession(second.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
		const result = await apiJson<{ summary: string }>("/v1/coding_tasks/" + second.id)
		expect(result.body.summary).toContain(second.branch)
		expect((await outputsAt(second.id, 1)).files).toHaveLength(2)
		expect(fakeGitHub.requests.slice(before).map((request) => request.path)).toEqual([])
	}, 300_000)
	it("checks out the branch it was asked for when a tag has the same name", async () => {
		const tree = fakeGitHub.git("acme/api", "rev-parse", "main^{tree}").trim()
		const tip = fakeGitHub.git("acme/api", "rev-parse", "main").trim()
		const onBranch = fakeGitHub
			.git("acme/api", "commit-tree", tree, "-p", tip, "-m", "On the branch")
			.trim()
		const onTag = fakeGitHub
			.git("acme/api", "commit-tree", tree, "-p", tip, "-m", "On the tag")
			.trim()
		fakeGitHub.git("acme/api", "update-ref", "refs/heads/release", onBranch)
		fakeGitHub.git("acme/api", "update-ref", "refs/tags/release", onTag)
		const repo = "/workspace/release"
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? {
						kind: "tool_call",
						name: "bash",
						arguments: { command: 'git log -1 --format="%H %s"', cwd: repo },
					}
				: { kind: "reply", text: `Log: ${req.toolOutputs[0] ?? ""}` },
		)
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			resources: [
				{
					type: "github_repository",
					url: "https://github.com/acme/api",
					mount_path: repo,
					authorization_token: TEST_GITHUB_TOKEN,
					checkout: { type: "branch", name: "release" },
				},
			],
		})
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [{ type: "user.message", content: [{ type: "text", text: "Show the tip." }] }],
			},
		})
		expect(sent.status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
		const reply = (await listAllEvents(session.id)).find((e) => e.type === "agent.message")
		expect(reply?.content?.[0]?.text).toBe(`Log: ${onBranch} On the branch`)
	}, 300_000)

	it(
		"keeps a sparse checkout's other folders in Git through commits, saves, a fork's new machine and a restore",
		{ timeout: 300_000, tags: ["acceptance"] },
		async () => {
			const tree = mkdtempSync(join(tmpdir(), "folders-"))
			for (const path of ["api/a.txt", "docs/d.txt", "web/w.txt", "web/x.txt", "root.txt"]) {
				mkdirSync(dirname(join(tree, path)), { recursive: true })
				writeFileSync(join(tree, path), `${path}\n`)
			}
			onAcme("-c", "core.bare=false", "--work-tree", tree, "add", "-A")
			const folders = onAcme("commit-tree", onAcme("write-tree"), "-m", "Folders")
			onAcme("update-ref", "refs/heads/folders", folders)
			rmSync(tree, { recursive: true })

			const repo = "/workspace/folders"
			const report =
				"echo STATUS; git status --porcelain; echo TREE; git ls-tree -r --name-only HEAD; echo FILES; find . -path ./.git -prune -o -type f -print | sort"
			const commands = new Map(
				Object.entries({
					"Edit inside.": `set -e; ${report}; echo in >> api/a.txt; git add -A; git commit -qm Inside; ${report}`,
					"Edit outside.": `set -e; mkdir web; echo changed > web/w.txt; echo new > web/new.txt; git add --sparse -A; git commit -qm Outside; ${report}`,
					"Look again.": report,
				}),
			)
			fakeOpenAI.setHandler((req) => {
				const command = commands.get(req.lastUserText)
				return command === undefined || req.toolOutputs.length > 0
					? { kind: "reply", text: `Seen:\n${req.toolOutputs.join("\n")}` }
					: { kind: "tool_call", name: "bash", arguments: { command, cwd: repo } }
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
				resources: [
					{
						type: "github_repository",
						url: "https://github.com/acme/api",
						mount_path: repo,
						authorization_token: TEST_GITHUB_TOKEN,
						checkout: { type: "branch", name: "folders" },
						sparse_paths: ["api", "missing"],
					},
				],
			})
			const changesOf = async (id: string, turn: number) => {
				const runs = await apiJson<{
					readonly data: ReadonlyArray<{ readonly id: string; readonly turn: number }>
				}>(`/v1/sessions/${id}/runs`)
				const run = runs.body.data.find((each) => each.turn === turn)
				const diff = await apiJson<{
					readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>
				}>(`/v1/sessions/${id}/runs/${run?.id}/diff`)
				return diff.body.files
					.filter(({ path }) => !path.startsWith(`${repo}/.git/`))
					.map(({ path, status }) => `${status} ${path.slice(repo.length + 1)}`)
			}

			const inside = await replyAfterTurn(session.id, "Edit inside.", 1)
			expect(inside).toContain(
				checkoutReport(
					"",
					"api/a.txt docs/d.txt root.txt web/w.txt web/x.txt",
					"./api/a.txt ./root.txt",
				),
			)
			expect(inside.split("STATUS")).toHaveLength(3)
			expect(inside.split("TREE\n")[2]).toBe(
				inside
					.split("TREE\n")[1]
					?.replace(/STATUS\n$/u, "")
					.trimEnd(),
			)
			expect(await changesOf(session.id, 1)).toEqual(["modified api/a.txt"])
			const commits = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				`/v1/sessions/${session.id}/workspace/commits`,
			)

			const both = checkoutReport(
				"",
				"api/a.txt docs/d.txt root.txt web/new.txt web/w.txt web/x.txt",
				"./api/a.txt ./root.txt ./web/new.txt ./web/w.txt",
			)
			expect(await replyAfterTurn(session.id, "Edit outside.", 2)).toContain(both)
			expect(await changesOf(session.id, 2)).toEqual(["added web/new.txt", "added web/w.txt"])

			const fork = await createResource<{ readonly id: string; readonly turn: number }>(
				`/v1/sessions/${session.id}/fork`,
				{},
			)
			expect(await replyAfterTurn(fork.id, "Look again.", fork.turn + 1)).toContain(both)
			expect(await changesOf(fork.id, fork.turn + 1)).toEqual([])

			const restored = await apiJson(`/v1/sessions/${session.id}/workspace/restore`, {
				method: "POST",
				body: { commit_id: commits.body.data[0]?.id },
			})
			expect(restored.status, JSON.stringify(restored.body)).toBe(200)
			expect(await replyAfterTurn(session.id, "Look again.", 3)).toContain(
				checkoutReport(
					"",
					"api/a.txt docs/d.txt root.txt web/w.txt web/x.txt",
					"./api/a.txt ./root.txt",
				),
			)
		},
	)

	it(
		"keeps the clone out of the first run's diff when the turn before it was taken back",
		{ timeout: 300_000, tags: ["acceptance"] },
		async () => {
			const repo = "/workspace/skipped"
			const busy = Promise.withResolvers<void>()
			fakeOpenAI.setHandler(async (req) => {
				if (req.lastUserText === "Hold the slot.") {
					await busy.promise
				}
				return req.lastUserText === "Add a file." && req.toolOutputs.length === 0
					? {
							kind: "tool_call",
							name: "bash",
							arguments: { command: "echo new > added.txt", cwd: repo },
						}
					: { kind: "reply", text: "Done." }
			})
			const limit = async (max_running_sessions: number) =>
				expect(
					(
						await apiJson(`/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, {
							method: "POST",
							body: { limits: { max_running_sessions } },
						})
					).status,
				).toBe(200)
			const send = async (id: string, text: string, actor: string) =>
				expect(
					(
						await apiJson(`/v1/sessions/${id}/events`, {
							method: "POST",
							body: { events: [{ ...userMessage(text), actor, admission: "queue" }] },
						})
					).status,
				).toBe(200)
			const slot = await createSession()
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
				resources: [
					{
						type: "github_repository",
						url: "https://github.com/acme/api",
						mount_path: repo,
						authorization_token: TEST_GITHUB_TOKEN,
					},
				],
			})
			try {
				await limit(1)
				await send(slot.id, "Hold the slot.", "alice")
				await send(session.id, "Never mind.", "alice")
				const waiting = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
					`/v1/sessions/${session.id}/inputs`,
				)
				await send(session.id, "Add a file.", "bob")
				const cancelled = await apiJson(
					`/v1/sessions/${session.id}/inputs/${waiting.body.data[0]?.id}`,
					{ method: "DELETE" },
				)
				expect(cancelled.status).toBe(200)
			} finally {
				busy.resolve()
				await limit(MAX_WORKSPACE_RUNNING_SESSIONS)
			}
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2, 240_000)
			const runs = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				`/v1/sessions/${session.id}/runs`,
			)
			expect(runs.body.data).toHaveLength(1)
			const diff = await apiJson<{ readonly files: ReadonlyArray<{ readonly path: string }> }>(
				`/v1/sessions/${session.id}/runs/${runs.body.data[0]?.id}/diff`,
			)
			expect(
				diff.body.files.map(({ path }) => path).filter((path) => !path.startsWith(`${repo}/.git/`)),
			).toEqual([`${repo}/added.txt`])
		},
	)

	it("saves the first output a turn on the machine writes, and skips by name a file it cannot save", async () => {
		const outputs = "/mnt/session/outputs"
		const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
			Object.entries({
				"Write it on the machine.": [
					{
						kind: "tool_call",
						name: "bash",
						arguments: {
							command: `printf '# Late\\n' > ${outputs}/report.md`,
						},
					},
				],
				"Leave an invalid name.": [
					{
						kind: "tool_call",
						name: "bash",
						arguments: {
							command: String.raw`printf 'invalid' > '${outputs}/back\slash.txt'; printf 'draft' > '${outputs}/draft.md'`,
						},
					},
				],
				"Remove the invalid name.": [
					{
						kind: "tool_call",
						name: "bash",
						arguments: { command: String.raw`rm -- '${outputs}/back\slash.txt'` },
					},
				],
			}),
		)
		fakeOpenAI.setHandler(
			(req) =>
				steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? { kind: "reply", text: "Done." },
		)
		const session = await createSession()
		const turn = async (text: string, number: number) => {
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(text)] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === number, 240_000)
		}
		await turn("Say hello.", 1)
		expect(await outputsAt(session.id, 1)).toMatchObject({ turn: 1, status: "saved", files: [] })
		await turn("Write it on the machine.", 2)
		expect(
			(await listAllEvents(session.id)).filter(
				(event) => event.type === "agent.tool_result" && event.is_error,
			),
		).toEqual([])
		const first = await outputsAt(session.id, 2)
		expect(savedPaths(first)).toEqual(["report.md"])
		expect((await fileBytes(first.files[0]?.id ?? "")).toString()).toBe("# Late\n")

		await turn("Leave an invalid name.", 3)
		const withInvalid = await outputsAt(session.id, 3)
		expect(withInvalid.status).toBe("saved")
		expect(savedPaths(withInvalid)).toEqual(["draft.md", "report.md"])
		expect(withInvalid.files[1]).toEqual(first.files[0])
		expect(withInvalid.skipped).toHaveLength(1)
		expect(withInvalid.skipped[0]?.path).toContain("slash.txt")
		expect(withInvalid.skipped[0]?.reason).toContain("Rename it to save it.")

		await turn("Remove the invalid name.", 4)
		const recovered = await outputsAt(session.id, 4)
		expect(savedPaths(recovered)).toEqual(["draft.md", "report.md"])
		expect(recovered.skipped).toEqual([])

		const archived = await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })
		expect(archived.status).toBe(200)
	}, 300_000)

	it(
		"saves what the model leaves in the outputs directory as files, byte for byte",
		{ timeout: 180_000, tags: ["acceptance"] },
		async () => {
			const outputs = "/mnt/session/outputs"
			const report = "# Q3\n\nSales rose 12%.\n"
			const totals = "region,total\nEMEA,4217\n"
			const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
				Object.entries({
					"Write the report.": [
						{
							kind: "tool_call",
							name: "write",
							arguments: { path: `${outputs}/report.md`, content: report },
						},
						{
							kind: "tool_call",
							name: "write",
							arguments: { path: `${outputs}/data/totals.csv`, content: totals },
						},
						{
							kind: "tool_call",
							name: "write",
							arguments: { path: "/workspace/notes.md", content: "private" },
						},
					],
					"Add a summary.": [
						{
							kind: "tool_call",
							name: "write",
							arguments: { path: `${outputs}/summary.md`, content: "Up 12%.\n" },
						},
					],
				}),
			)
			fakeOpenAI.setHandler(
				(req) =>
					steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
						kind: "reply",
						text: `Done: ${req.toolOutputs.join(" | ")}`,
					},
			)
			const startCount = fakeOpenAI.requests.length
			const session = await createSession()
			expect(await outputsAt(session.id, 0)).toMatchObject({ turn: 0, status: "none", files: [] })
			await replyAfterTurn(session.id, "Write the report.", 1)
			const first = await outputsAt(session.id, 1)
			expect(first).toMatchObject({
				turn: 1,
				status: "saved",
				files: [
					{
						sha256: sha256(Buffer.from(totals)),
						size: Buffer.byteLength(totals),
						content_type: "text/csv",
						origin: { type: "session", session_id: session.id, turn: 1, path: "data/totals.csv" },
					},
					{
						sha256: sha256(Buffer.from(report)),
						size: Buffer.byteLength(report),
						content_type: "text/markdown",
						origin: { type: "session", session_id: session.id, turn: 1, path: "report.md" },
					},
				],
				skipped: [],
			})
			expect((await fileBytes(first.files[1]?.id ?? "")).toString()).toBe(report)

			await replyAfterTurn(session.id, "Anything else?", 2)
			expect((await outputsAt(session.id, 2)).files).toEqual(first.files)

			await replyAfterTurn(session.id, "Add a summary.", 3)
			const second = await outputsAt(session.id, 3)
			expect(second.files.map((file) => [file.origin.path, file.origin.turn])).toEqual([
				["data/totals.csv", 1],
				["report.md", 1],
				["summary.md", 3],
			])
			for (const file of second.files) {
				const bytes = await fileBytes(file.id)
				expect([file.origin.path, bytes.byteLength, sha256(bytes)]).toEqual([
					file.origin.path,
					file.size,
					file.sha256,
				])
			}
			const historyPath = `/v1/sessions/${session.id}/outputs/history`
			const latest = await apiJson<{
				readonly data: ReadonlyArray<{
					readonly turn: number
					readonly files: ReadonlyArray<{ readonly id: string }>
				}>
				readonly next_page: string | null
			}>(`${historyPath}?order=desc&limit=2`)
			expect(latest.status).toBe(200)
			expect(latest.body.data.map((capture) => capture.turn)).toEqual([3, 2])
			expect(latest.body.data[0]?.files).toEqual(second.files)
			expect(latest.body.next_page).not.toBeNull()
			const older = await apiJson<{
				readonly data: ReadonlyArray<{
					readonly turn: number
					readonly files: ReadonlyArray<{ readonly id: string }>
				}>
				readonly next_page: string | null
			}>(`${historyPath}?order=desc&limit=2&page=${latest.body.next_page}`)
			expect(older.status).toBe(200)
			expect(older.body.data.map((capture) => capture.turn)).toEqual([1])
			expect(older.body.data[0]?.files).toEqual(first.files)
			expect(older.body.next_page).toBeNull()
			expect((await fileBytes(older.body.data[0]?.files[1]?.id ?? "")).toString()).toBe(report)

			const systemText = fakeOpenAI.requests[startCount]?.messages
				.filter((message) => message.role === "system" || message.role === "developer")
				.map((message) => message.text)
				.join("\n")
			expect(systemText).toMatch(
				/\/mnt\/session\/outputs\b[^.]*saved for the user[^.]*completed turn/u,
			)
			expect(systemText).toContain("A file over 100 MiB is not saved")
			expect(systemText).toContain("Only the first 500 files in path order are saved")
		},
	)

	it("saves files at the exact limits from storage without starting a machine", async () => {
		const chunkSize = 256 * 1024
		const fileSize = 4 * chunkSize
		const names = ["a", "b", "c", "d"]
		const scripts = names.flatMap((name) => {
			const path = JSON.stringify(`/mnt/session/outputs/${name}.txt`)
			const chunk = `${JSON.stringify(name)}.repeat(${chunkSize})`
			const append = (last: string) =>
				`await tools.edit({ path: ${path}, edits: [{ oldText: "!", newText: ${chunk} + ${JSON.stringify(last)} }] });`
			return [
				`await tools.write({ path: ${path}, content: ${chunk}.slice(1) + "!" }); ${append("!")}`,
				`${append("!")} ${append(name)}`,
			]
		})
		fakeOpenAI.setHandler((request) => {
			const code = scripts[request.toolOutputs.length]
			return code === undefined
				? { kind: "reply", text: "Done." }
				: { kind: "tool_call", name: "codemode", arguments: { code } }
		})
		const session = await createSession()
		await replyAfterTurn(session.id, "Write four reports.", 1)
		const results = (await listAllEvents(session.id)).filter(
			(event) => event.type === "agent.tool_result",
		)
		expect(
			results.map((result) => result.is_error),
			JSON.stringify(results).slice(0, 2000),
		).toEqual(scripts.map(() => false))
		const saved = await outputsAt(session.id, 1)
		expect(saved.skipped).toEqual([])
		expect(saved.files.map((file) => [file.origin.path, file.size])).toEqual(
			names.map((name) => [`${name}.txt`, fileSize]),
		)
	}, 180_000)

	it("saves an output larger than one read batch from storage, with its sha256", async () => {
		const path = JSON.stringify("/mnt/session/outputs/large.txt")
		const chunk = 256 * 1024
		const appends = 8
		const size = chunk * (appends + 1)
		const append = `await tools.edit({ path: ${path}, edits: [{ oldText: "!", newText: "x".repeat(${chunk}) + "!" }] });`
		const scripts = [
			`await tools.write({ path: ${path}, content: "x".repeat(${chunk - 1}) + "!" });`,
			...Array.from({ length: appends / 2 }, () => `${append} ${append}`),
		]
		fakeOpenAI.setHandler((request) => {
			const code = scripts[request.toolOutputs.length]
			return code === undefined
				? { kind: "reply", text: "Done." }
				: { kind: "tool_call", name: "codemode", arguments: { code } }
		})
		const session = await createSession()
		await replyAfterTurn(session.id, "Write one large report.", 1)
		const results = (await listAllEvents(session.id)).filter(
			(event) => event.type === "agent.tool_result",
		)
		expect(
			results.map((result) => result.is_error),
			JSON.stringify(results).slice(0, 2000),
		).toEqual(scripts.map(() => false))
		const saved = await outputsAt(session.id, 1)
		expect(saved.skipped).toEqual([])
		expect(saved.status).toBe("saved")
		expect(saved.files.map((file) => [file.origin.path, file.size])).toEqual([["large.txt", size]])
		const expected = createHash("sha256")
			.update(`${"x".repeat(size - 1)}!`)
			.digest("hex")
		expect(saved.files[0]?.sha256).toBe(expected)
		const bytes = await fileBytes(saved.files[0]?.id ?? "")
		expect(createHash("sha256").update(bytes).digest("hex")).toBe(expected)
	}, 180_000)

	it(
		"sets up a later session's machine from the layer the first one built, without running setup in either",
		{ timeout: 300_000, tags: ["acceptance"] },
		async () => {
			const count = countLogged(workerLogs)
			const builtBefore = count("Environment layer built")
			const restoredBefore = count("Machine set up from environment layer")
			const snapshotsBefore = count("Machine set up from environment layer snapshot")

			const environment = await createResource<{ readonly id: string }>("/v1/environments", {
				name: "Layered environment",
				config: {
					type: "cloud",
					setup: {
						script:
							"mkdir -p /home/agent/layered && printf LAYER-77 > /home/agent/layered/proof.txt",
					},
				},
			})
			fakeOpenAI.setHandler((req) => {
				const [output] = req.toolOutputs
				return output === undefined
					? {
							kind: "tool_call",
							name: "bash",
							arguments: {
								command:
									"cat /home/agent/layered/proof.txt; test -e /var/lib/checkfu-setup || echo ' NO-SETUP-RUN'",
							},
						}
					: { kind: "reply", text: `The machine says: ${output}` }
			})
			const seen: Array<string> = []
			for (const turn of [1, 2]) {
				if (turn === 2) {
					const deadline = Date.now() + 60_000
					const ready = "Environment snapshot ready " + environment.id
					while (count(ready) === 0 && Date.now() < deadline) {
						await sleep(250)
					}
					expect(count(ready)).toBe(1)
				}
				const session = await createResource<SessionResource>("/v1/sessions", {
					agent: agentId,
					environment_id: environment.id,
				})
				const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
					method: "POST",
					body: { events: [userMessage("Read the proof file.")] },
				})
				expect(sent.status, JSON.stringify(sent.body)).toBe(200)
				await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
				const events = await listAllEvents(session.id)
				const result = events.find((e) => e.type === "agent.tool_result")
				seen.push(result?.content?.map((block) => block.text).join("") ?? "")
			}
			for (const output of seen) {
				expect(output).toContain("LAYER-77 NO-SETUP-RUN")
			}
			expect(count("Environment layer built") - builtBefore).toBe(1)
			expect(count("Machine set up from environment layer") - restoredBefore).toBe(2)
			expect(count("Machine set up from environment layer snapshot") - snapshotsBefore).toBe(1)
		},
	)

	it("runs a script that calls the workspace tools", async () => {
		const script = [
			'await tools.write({ path: "/workspace/notes/script.txt", content: "MANGO-3" });',
			'const text = await tools.read({ path: "/workspace/notes/script.txt" });',
			"return text;",
		].join("\n")
		fakeOpenAI.setHandler((req) => {
			const [output] = req.toolOutputs
			if (req.lastUserText === "Run the script.") {
				return output === undefined
					? { kind: "tool_call", name: "codemode", arguments: { code: script } }
					: { kind: "reply", text: `The script returned: ${output}` }
			}
			return output === undefined
				? { kind: "tool_call", name: "read", arguments: { path: "/workspace/notes/script.txt" } }
				: { kind: "reply", text: `The file says: ${output}` }
		})

		const session = await createSession()
		const send = (text: string) =>
			apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})

		expect((await send("Run the script.")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1)
		expect((await send("What is in the script file?")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2)

		const events = await listAllEvents(session.id)
		const uses = events.filter((e) => e.type === "agent.tool_use")
		const [ran] = uses
		expect(uses.map((e) => e.name)).toEqual(["codemode", "read"])
		expect(ran).toMatchObject({ input: { code: script } })
		const results = events.filter((e) => e.type === "agent.tool_result")
		expect(results.map((e) => e.tool_use_id)).toEqual(uses.map((e) => e.tool_use_id))
		const [ranResult, readResult] = results
		expect(ranResult).toMatchObject({ tool_use_id: ran?.tool_use_id, is_error: false })
		expect(ranResult?.content?.map((block) => block.text).join("")).toContain("MANGO-3")
		expect(readResult?.content?.map((block) => block.text).join("")).toContain("MANGO-3")
		const replies = events.filter((e) => e.type === "agent.message").map((e) => e.content)
		expect(replies[0]?.[0]?.text).toContain("MANGO-3")
		expect(replies[1]?.[0]?.text).toContain("MANGO-3")
	}, 60_000)

	it("replays a recorded turn on a fork with each call answered from the recording, so no tool runs", async () => {
		const note = { path: "/workspace/notes/replay.txt", content: "MANGO-3" }
		let replaying = false
		fakeOpenAI.setHandler((req) => {
			const outputs = req.toolOutputs
			if (req.lastUserText === "Write the note.") {
				if (outputs.length === 0) {
					return { kind: "tool_call", name: "write", arguments: note }
				}
				return replaying && outputs.length === 1
					? { kind: "tool_call", name: "read", arguments: { path: note.path } }
					: { kind: "reply", text: `Saw: ${outputs.join(" | ")}` }
			}
			return outputs.length === 0
				? { kind: "tool_call", name: "read", arguments: { path: note.path } }
				: { kind: "reply", text: `The note says: ${outputs.join(" | ")}` }
		})

		const session = await createSession()
		const send = (id: string, text: string) =>
			apiJson(`/v1/sessions/${id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
		expect((await send(session.id, "Write the note.")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1)
		const recorded = await listAllEvents(session.id)
		const written = recorded.find((e) => e.type === "agent.tool_result")
		expect(written).toMatchObject({ is_error: false })

		replaying = true
		const replay = await apiJson<{ readonly id: string }>(`/v1/sessions/${session.id}/replay`, {
			method: "POST",
			body: { turn: 1 },
		})
		expect(replay.status).toBe(201)
		const fork = replay.body.id
		await waitForSession(fork, (s) => s.status === "idle" && s.turn === 1)
		const replayed = await listAllEvents(fork)
		const results = replayed.filter((e) => e.type === "agent.tool_result")
		expect(results.map((e) => e.is_error)).toEqual([false, true])
		expect(results[0]?.content?.map((block) => block.text).join("")).toBe(
			written?.content?.map((block) => block.text).join(""),
		)
		expect(results[1]?.content?.map((block) => block.text).join("")).toBe(NOT_RECORDED)

		expect((await send(fork, "Read the note.")).status).toBe(200)
		await waitForSession(fork, (s) => s.status === "idle" && s.turn === 2)
		const afterwards = (await listAllEvents(fork)).filter((e) => e.type === "agent.tool_result")
		expect(afterwards.at(-1)).toMatchObject({ is_error: true })
		expect((await send(session.id, "Read the note.")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2)
		const original = (await listAllEvents(session.id)).filter((e) => e.type === "agent.tool_result")
		expect(
			original
				.at(-1)
				?.content?.map((block) => block.text)
				.join(""),
		).toContain("MANGO-3")
	}, 60_000)

	it("saves a script's full output to the workspace when the model sees only part of it", async () => {
		const script = String.raw`text("a".repeat(30000) + "\nMIDDLE-KIWI\n" + "b".repeat(90000))`
		let saved: string | undefined
		fakeOpenAI.setHandler((req) => {
			const [output] = req.toolOutputs
			if (req.lastUserText === "Print a lot.") {
				if (output === undefined) {
					return { kind: "tool_call", name: "codemode", arguments: { code: script } }
				}
				saved = /\[Full output: (\S+) /u.exec(output)?.[1]
				return { kind: "reply", text: `Saved at ${saved ?? "nowhere"}` }
			}
			return output === undefined
				? { kind: "tool_call", name: "read", arguments: { path: saved ?? "/missing" } }
				: { kind: "reply", text: output.includes("MIDDLE-KIWI") ? "Found it." : "Not there." }
		})

		const session = await createSession()
		const send = (text: string) =>
			apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})

		expect((await send("Print a lot.")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1)
		expect(saved).toMatch(/^\/workspace\/\.scripts\/pi-codemode-[^/]+\/output\.txt$/u)
		expect((await send("Read it back.")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2)

		const events = await listAllEvents(session.id)
		const [scriptResult] = events.filter((e) => e.type === "agent.tool_result")
		expect(scriptResult?.content?.map((block) => block.text).join("")).not.toContain("MIDDLE-KIWI")
		expect(events.filter((e) => e.type === "agent.message").map((e) => e.content)).toEqual([
			[{ type: "text", text: `Saved at ${saved ?? ""}` }],
			[{ type: "text", text: "Found it." }],
		])
	}, 90_000)

	it("keeps an interrupted script's output out of the replacement turn", async () => {
		const interrupted = 'await tools.bash({command:"sleep 12"}); text("stale".repeat(24000))'
		const live = String.raw`text("a".repeat(30000) + "\nREPLACEMENT\n" + "b".repeat(90000))`
		let saved: string | undefined
		fakeOpenAI.setHandler((req) => {
			if (req.lastUserText === "Warm the workspace.") {
				return req.toolOutputs.length > 0
					? { kind: "reply", text: "Ready." }
					: { kind: "tool_call", name: "bash", arguments: { command: "echo ready" } }
			}
			const output = req.toolOutputs.at(-1)
			if (req.lastUserText === "Check the saved output.") {
				return output === undefined
					? {
							kind: "tool_call",
							name: "bash",
							arguments: {
								command: `saved='${saved ?? "/missing"}'; test "$(find /workspace/.scripts -type f)" = "$saved" && grep -qx REPLACEMENT "$saved" && echo unique-replacement`,
							},
						}
					: {
							kind: "reply",
							text: output.includes("unique-replacement")
								? "Found the replacement."
								: "Output missing.",
						}
			}
			if (output !== undefined) {
				if (req.lastUserText === "Save the replacement output.") {
					saved = /\[Full output: (\S+) /u.exec(output)?.[1]
				}
				return {
					kind: "reply",
					text: saved === undefined ? "Output unavailable." : "Output saved.",
				}
			}
			return {
				kind: "tool_call",
				name: "codemode",
				arguments: { code: req.lastUserText === "Interrupt the script." ? interrupted : live },
			}
		})
		const session = await createSession()
		const send = (events: ReadonlyArray<unknown>) =>
			apiJson(`/v1/sessions/${session.id}/events`, { method: "POST", body: { events } })
		expect((await send([userMessage("Warm the workspace.")])).status).toBe(200)
		await waitForSession(
			session.id,
			(state) => state.status === "idle" && state.turn === 1,
			120_000,
		)
		expect((await send([userMessage("Interrupt the script.")])).status).toBe(200)
		await fakeOpenAI.waitForRequest((req) => req.lastUserText === "Interrupt the script.")
		await sleep(3000)
		expect((await send([{ type: "user.interrupt" }])).status).toBe(200)
		await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 2, 60_000)
		expect((await send([userMessage("Save the replacement output.")])).status).toBe(200)
		await waitForSession(
			session.id,
			(state) => state.status === "idle" && state.turn === 3,
			120_000,
		)
		expect(saved).toMatch(/^\/workspace\/\.scripts\/pi-codemode-[^/]+\/output\.txt$/u)
		expect((await send([userMessage("Check the saved output.")])).status).toBe(200)
		await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 4, 60_000)
		const events = await listAllEvents(session.id)
		const text = events
			.filter((event) => event.type === "agent.tool_result")
			.flatMap((event) => event.content?.map((content) => content.text) ?? [])
			.join("\n")
		expect(text).not.toContain("stalestale")
		expect(events.findLast((event) => event.type === "agent.message")?.content).toEqual([
			{ type: "text", text: "Found the replacement." },
		])
	}, 180_000)

	it("settles a turn whose script emits an image past the result budget, with the result-size error", async () => {
		const script = `image("data:image/png;base64,iVBORw0KGgoA" + "A".repeat(${4 * Math.ceil((1.2 * 1024 * 1024) / 3)})); return "drew"`
		fakeOpenAI.setHandler((req) => {
			const [output] = req.toolOutputs
			return output === undefined
				? { kind: "tool_call", name: "codemode", arguments: { code: script } }
				: { kind: "reply", text: "Drawn." }
		})

		const session = await createSession()
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [{ type: "user.message", content: [{ type: "text", text: "Draw it." }] }],
			},
		})
		expect(sent.status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 60_000)

		const events = await listAllEvents(session.id)
		const [result] = events.filter((e) => e.type === "agent.tool_result")
		expect(result?.is_error).toBe(true)
		expect(result?.content?.map((block) => block.text).join("")).toContain(
			"Write large output to a file in /workspace",
		)
		expect(events.filter((e) => e.type === "agent.message").map((e) => e.content)).toEqual([
			[{ type: "text", text: "Drawn." }],
		])
	}, 90_000)

	it("ends a script that never yields and answers the next turn", async () => {
		fakeOpenAI.setHandler((req) => {
			const [output] = req.toolOutputs
			if (req.lastUserText === "Spin forever.") {
				return output === undefined
					? { kind: "tool_call", name: "codemode", arguments: { code: "while (true) {}" } }
					: { kind: "reply", text: "The script did not finish." }
			}
			return { kind: "reply", text: "Still here." }
		})

		const session = await createSession()
		const send = (text: string) =>
			apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})

		expect((await send("Spin forever.")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 60_000)
		expect((await send("Are you there?")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2)

		const events = await listAllEvents(session.id)
		const [result] = events.filter((e) => e.type === "agent.tool_result")
		expect(result?.is_error).toBe(true)
		expect(result?.content?.map((block) => block.text).join("")).toContain("timed out")
		expect(events.filter((e) => e.type === "agent.message").map((e) => e.content)).toEqual([
			[{ type: "text", text: "The script did not finish." }],
			[{ type: "text", text: "Still here." }],
		])
	}, 90_000)
	it("keeps a credential's secret in its vault's connection object until the credential ends", async () => {
		const token = "tok_workerd_SECRET_do_not_leak"
		const replacement = "tok_workerd_ROTATED_do_not_leak"
		const vault = await createResource<{ readonly id: string }>("/v1/vaults", {
			display_name: "workerd",
		})
		const credential = await createResource<{ readonly id: string }>(
			`/v1/vaults/${vault.id}/credentials`,
			{
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: ["https://mcp.example.com/mcp"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			},
		)
		const path = `/v1/vaults/${vault.id}/credentials/${credential.id}`
		const rotate = () =>
			apiJson<{ readonly error?: { readonly message: string } }>(path, {
				method: "POST",
				body: { token: replacement },
			})

		expect((await rotate()).status).toBe(200)

		const prefix = "https://mcp.example.com/"
		const longest = `${prefix}${"a".repeat(2048 - prefix.length)}`
		const long = await apiJson<{ readonly id: string }>(`/v1/vaults/${vault.id}/credentials`, {
			method: "POST",
			body: {
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: [longest] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			},
		})
		expect(long.status).toBe(201)
		const repeated = await apiJson(`/v1/vaults/${vault.id}/credentials`, {
			method: "POST",
			body: {
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: [longest] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			},
		})
		expect(repeated.status).toBe(409)

		const listed = async () =>
			(
				await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
					`/v1/vaults/${vault.id}/credentials?order=desc`,
					{ method: "GET" },
				)
			).body.data.map(({ id }) => id)
		const listDeadline = Date.now() + 10_000
		while ((await listed()).length < 2 && Date.now() < listDeadline) {
			await sleep(100)
		}
		expect(await listed()).toEqual([long.body.id, credential.id])

		const archived = await apiJson<{
			readonly archived_at: string | null
			readonly custody: string
		}>(`${path}/archive`, { method: "POST" })
		expect(archived.status).toBe(200)
		expect(archived.body.archived_at).not.toBeNull()
		expect(archived.body.custody).toBe("erased")
		const afterArchive = await rotate()
		expect(afterArchive.status).toBe(409)
		expect(afterArchive.body.error?.message).toContain("is archived")

		const deleted = await apiJson<{ readonly type: string }>(path, { method: "DELETE" })
		expect(deleted).toEqual({
			status: 200,
			body: { id: credential.id, type: "vault_credential_deleted" },
		})

		const ended = await apiJson<{
			readonly custody: { readonly held: number; readonly erasing: number }
		}>(`/v1/vaults/${vault.id}/archive`, { method: "POST" })
		expect(ended.status).toBe(200)
		expect(ended.body.custody.held).toBe(0)
		const owed = async () =>
			(
				await apiJson<{ readonly custody: { readonly erasing: number } }>(
					`/v1/vaults/${vault.id}`,
					{ method: "GET" },
				)
			).body.custody.erasing
		const vaultDeadline = Date.now() + 10_000
		while ((await owed()) !== 0 && Date.now() < vaultDeadline) {
			await sleep(100)
		}
		expect(await owed()).toBe(0)
		const longAfter = await apiJson<{ readonly custody: string }>(
			`/v1/vaults/${vault.id}/credentials/${long.body.id}`,
			{ method: "GET" },
		)
		expect(longAfter.body.custody).toBe("erased")
		expect((await apiFetch(path)).status).toBe(404)
		expect((await rotate()).status).toBe(404)

		const logDeadline = Date.now() + 10_000
		while (
			!stripAnsi(workerLogs.join("")).includes("Vault secrets erased") &&
			Date.now() < logDeadline
		) {
			await sleep(100)
		}
		const logged = stripAnsi(workerLogs.join(""))
		expect(logged).toContain("Credential secret erased")
		expect(logged).toContain("Vault secrets erased")
		expect(logged).toContain(credential.id)
		expect(logged).not.toContain(token)
		expect(logged).not.toContain(replacement)
	}, 30_000)

	it("binds the current owner of a maximum-length server URL independently in each vault", async () => {
		const prefix = "https://mcp.example.com/"
		const url = `${prefix}${"a".repeat(MAX_MCP_SERVER_URL_LENGTH - prefix.length)}`
		const alternate = url.replace("mcp.example.com", "MCP.EXAMPLE.COM")
		const { body: source, status } = await apiJson<{ readonly model: { readonly id: string } }>(
			`/v1/agents/${agentId}`,
		)
		expect(status).toBe(200)
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Vault ownership",
			model: source.model,
			mcp_servers: [{ type: "url", name: "docs", url: alternate }],
		})
		const vault = () =>
			createResource<{ readonly id: string }>("/v1/vaults", { display_name: "Workerd claims" })
		const first = await vault()
		const second = await vault()
		const collection = `/v1/vaults/${first.id}/credentials`
		const token = `synthetic-${first.id}`
		const payload = (url: string) => ({
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: [url] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				token,
			},
		})
		const credential = await createResource<{ readonly id: string }>(collection, payload(alternate))
		const other = await createResource<{ readonly id: string }>(
			`/v1/vaults/${second.id}/credentials`,
			payload(url),
		)
		const duplicate = await apiJson(collection, { method: "POST", body: payload(url) })
		expect(duplicate.status).toBe(409)
		const binding = async (vault_id: string, credential_id?: string) => {
			const session = await createResource<{
				readonly id: string
				readonly mcp_server_credentials: unknown
			}>("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
				vault_ids: [vault_id],
			})
			expect(session.mcp_server_credentials).toEqual(
				credential_id === undefined ? [] : [{ vault_id, credential_id, mcp_server_name: "docs" }],
			)
		}
		await binding(first.id, credential.id)
		await binding(second.id, other.id)
		const archive = () => apiJson(`${collection}/${credential.id}/archive`, { method: "POST" })
		expect((await archive()).status).toBe(200)
		await binding(first.id)
		const replacement = await createResource<{ readonly id: string }>(collection, payload(url))
		expect(replacement.id).not.toBe(credential.id)
		expect((await archive()).status).toBe(200)
		await binding(first.id, replacement.id)
		await binding(second.id, other.id)
	}, 60_000)

	it("interrupts a running turn and answers the message queued behind it", async () => {
		const holdPrompt = "hold-for-interrupt"
		const queuedPrompt = "queued-after-interrupt"

		fakeOpenAI.setHandler((req) => {
			if (req.lastUserText === holdPrompt) {
				return { kind: "hold" }
			}
			return {
				kind: "reply",
				text: `Answered queued: ${req.lastUserText}`,
				inputTokens: 15,
				outputTokens: 8,
			}
		})

		const session = await createSession()

		const startRes = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [{ type: "user.message", content: [{ type: "text", text: holdPrompt }] }],
			},
		})
		expect(startRes.status).toBe(200)

		const heldRequest = await fakeOpenAI.waitForRequest((req) => req.lastUserText === holdPrompt)

		const queuedRes = await apiJson<{ readonly data: ReadonlyArray<{ readonly turn: number }> }>(
			`/v1/sessions/${session.id}/events`,
			{
				method: "POST",
				body: {
					events: [{ type: "user.message", content: [{ type: "text", text: queuedPrompt }] }],
				},
			},
		)
		expect(queuedRes.status).toBe(200)
		expect(queuedRes.body.data[0]?.turn).toBe(2)

		const interruptRes = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [{ type: "user.interrupt" }],
			},
		})
		expect(interruptRes.status).toBe(200)

		await Promise.race([
			heldRequest.waitAborted,
			sleep(15_000).then(() => {
				throw new Error("Timed out waiting for held OpenAI request to abort on user.interrupt")
			}),
		])

		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2)

		const events = await listAllEvents(session.id)
		expect(events.map((e) => e.type)).toEqual([
			"user.message",
			"session.status_running",
			"span.model_request_start",
			"user.message",
			"user.interrupt",
			"span.model_request_end",
			"session.status_idle",
			"session.status_running",
			"span.model_request_start",
			"agent.message",
			"span.model_request_end",
			"session.status_idle",
		])

		const idleEvents = events.filter((e) => e.type === "session.status_idle")
		expect(idleEvents.map((e) => e.stop_reason)).toEqual([
			{ type: "end_turn" },
			{ type: "end_turn" },
		])
		expect(events.find((e) => e.type === "agent.message")?.content).toEqual([
			{ type: "text", text: `Answered queued: ${queuedPrompt}` },
		])

		const turn2Request = fakeOpenAI.requests.find((req) => req.lastUserText === queuedPrompt)
		expect(turn2Request?.userTexts).toEqual([queuedPrompt])
	}, 30_000)

	it("previews model text live and reconciles it to the buffered event", async () => {
		const partialShown = Promise.withResolvers<void>()
		fakeOpenAI.setHandler(async () => {
			await sleep(300)
			return {
				kind: "reply",
				text: "Live preview.",
				holdAfter: { splitAt: "Live ".length, release: partialShown.promise },
			}
		})
		const session = await createSession()
		const client = new Checkfu({ baseURL: baseUrl, apiKey: TEST_API_KEY })
		try {
			const stream = await client.sessions.events.stream(session.id, {
				event_deltas: ["agent.message"],
			})
			await client.sessions.events.send(session.id, {
				events: [
					{ type: "user.message", content: [{ type: "text", text: "Show a live preview" }] },
				],
			})
			let eventId: string | undefined
			let preview: SessionMessagePreview | undefined
			let sawPartial = false
			let final:
				| { readonly id: string; readonly content: ReadonlyArray<{ readonly text: string }> }
				| undefined
			for await (const event of stream) {
				if (event.type === "event_start" && event.event.type === "agent.message") {
					eventId = event.event.id
				}
				if (event.type === "event_start" || event.type === "event_delta") {
					expect(final).toBeUndefined()
				}
				preview = accumulateSessionEvent(preview, event)
				if (!sawPartial && preview?.content[0]?.text === "Live ") {
					sawPartial = true
					partialShown.resolve()
				}
				if (event.type === "agent.message") {
					final = event
				}
				if (event.type === "session.status_idle") {
					break
				}
			}
			expect(sawPartial).toBe(true)
			expect(preview).toMatchObject({ id: eventId, settled: true })
			expect(preview?.content[0]?.text).toBe("Live preview.")
			expect(final?.id).toBe(eventId)
			expect(final?.content).toEqual([{ type: "text", text: "Live preview." }])
			const saved = await listAllEvents(session.id)
			expect(
				saved.some((event) => event.type === "event_start" || event.type === "event_delta"),
			).toBe(false)
			expect(saved.find((event) => event.type === "agent.message")?.id).toBe(eventId)
			const filtered: Array<string> = []
			for await (const event of client.sessions.events.list(session.id, {
				types: ["user.message", "agent.message"],
				limit: 1,
			})) {
				filtered.push(event.type)
			}
			expect(filtered).toEqual(["user.message", "agent.message"])
		} finally {
			partialShown.resolve()
			await client.close()
		}
	}, 30_000)

	it("streams committed events over SSE as they happen, resumes from a cursor and ends on archive", async () => {
		fakeOpenAI.setHandler(() => ({
			kind: "reply",
			text: "Streamed.",
			inputTokens: 5,
			outputTokens: 3,
		}))
		const session = await createSession()
		const streamPath = `/v1/sessions/${session.id}/events/stream`

		const openStream = async (lastEventId?: string) => {
			const res = await fetch(`${baseUrl}${streamPath}`, {
				headers: {
					...AUTH_HEADERS,
					...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }),
				},
			})
			const reader = res.body?.getReader()
			const decoder = new TextDecoder()
			let buffer = ""
			const next = async (): Promise<{ id: string; event: string } | null> => {
				while (reader !== undefined) {
					const boundary = buffer.indexOf("\n\n")
					if (boundary >= 0) {
						const block = buffer.slice(0, boundary)
						buffer = buffer.slice(boundary + 2)
						const field = (name: string) =>
							block
								.split("\n")
								.find((line) => line.startsWith(`${name}: `))
								?.slice(name.length + 2)
						const id = field("id")
						const event = field("event")
						if (id !== undefined && event !== undefined) {
							return { id, event }
						}
						continue
					}
					const chunk = await reader.read()
					if (chunk.done) {
						return null
					}
					buffer += decoder.decode(chunk.value, { stream: true })
				}
				return null
			}
			const until = async (type: string, timeoutMs = 15_000) => {
				const frames: Array<{ id: string; event: string }> = []
				const read = (async () => {
					for (;;) {
						const frame = await next()
						if (frame === null) {
							throw new Error(`SSE ended before ${type}: ${JSON.stringify(frames)}`)
						}
						frames.push(frame)
						if (frame.event === type) {
							return frames
						}
					}
				})()
				return Promise.race([
					read,
					sleep(timeoutMs).then(() => {
						throw new Error(`Timed out waiting for ${type}: ${JSON.stringify(frames)}`)
					}),
				])
			}
			return { res, next, until, cancel: () => reader?.cancel() }
		}

		const live = await openStream()
		expect(live.res.status).toBe(200)
		expect(live.res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8")
		await sleep(500)

		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [{ type: "user.message", content: [{ type: "text", text: "stream me" }] }] },
		})
		expect(sent.status).toBe(200)
		const turn = await live.until("session.status_idle")
		expect(turn.map((frame) => frame.event)).toEqual([
			"user.message",
			"session.status_running",
			"span.model_request_start",
			"agent.message",
			"span.model_request_end",
			"session.status_idle",
		])
		expect(turn.map((frame) => Number(frame.id))).toEqual([1, 2, 3, 4, 5, 6])
		await live.cancel()

		const resumed = await openStream("2")
		expect(resumed.res.status).toBe(200)
		const rest = await resumed.until("session.status_idle")
		expect(rest.map((frame) => frame.id)).toEqual(["3", "4", "5", "6"])

		const ahead = await openStream("100")
		expect(ahead.res.status).toBe(200)

		const archiveRes = await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })
		expect([200, 202]).toContain(archiveRes.status)
		const ending = await resumed.until("session.archived")
		expect(ending.at(-1)?.event).toBe("session.archived")
		expect(await resumed.next()).toBeNull()
		expect(
			await Promise.race([ahead.next(), sleep(15_000).then(() => "still open after archive")]),
		).toBeNull()

		const caughtUp = await openStream(ending.at(-1)?.id)
		expect(caughtUp.res.status).toBe(204)
	}, 60_000)

	it("starts a machine at the first command and keeps the workspace and outputs, but no other files, across sleep", async () => {
		const dir = "/workspace/shell"
		const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
			Object.entries({
				"Note it.": [
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: `${dir}/notes.txt`, content: "from the file tool\n" },
					},
				],
				"Run it.": [
					{
						kind: "tool_call",
						name: "bash",
						arguments: {
							command:
								"cat notes.txt && echo built > out.txt && git --version >/dev/null && node --version",
							cwd: dir,
						},
					},
				],
				"Read what it built.": [
					{ kind: "tool_call", name: "read", arguments: { path: `${dir}/out.txt` } },
				],
				"Find the text files.": [
					{ kind: "tool_call", name: "find", arguments: { path: dir, pattern: "*.txt" } },
				],
				"Search for it.": [
					{ kind: "tool_call", name: "grep", arguments: { path: dir, query: "built" } },
				],
				"Write a changelog and see it.": [
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: `${dir}/CHANGELOG.md`, content: "## 2.0.0\n" },
					},
					{ kind: "tool_call", name: "bash", arguments: { command: `cat ${dir}/CHANGELOG.md` } },
				],
				"Leave a mark outside.": [
					{
						kind: "tool_call",
						name: "bash",
						arguments: {
							command: String.raw`touch /tmp/outside ~/.outside && mkdir -p /mnt/session/outputs && printf 'kept output\n' > /mnt/session/outputs/kept.txt && echo left`,
						},
					},
				],
				"Is it still there?": [
					{
						kind: "tool_call",
						name: "bash",
						arguments: {
							command:
								"cat out.txt CHANGELOG.md /mnt/session/outputs/kept.txt; ls /tmp/outside ~/.outside 2>/dev/null | wc -l",
							cwd: dir,
						},
					},
				],
				"Fail.": [
					{ kind: "tool_call", name: "bash", arguments: { command: "echo no >&2; exit 3" } },
				],
				"Take too long.": [
					{ kind: "tool_call", name: "bash", arguments: { command: "sleep 30", timeout: 1 } },
				],
				"Script it.": [
					{
						kind: "tool_call",
						name: "codemode",
						arguments: {
							code: 'await tools.bash({ command: "sleep 1" });\nawait tools.bash({ command: "echo b" });\nreturn "scripted";',
						},
					},
				],
			}),
		)
		fakeOpenAI.setHandler(
			(req) =>
				steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
					kind: "reply",
					text: `Done: ${req.toolOutputs.at(-1) ?? ""}`,
				},
		)
		const session = await createSession()
		let number = 0
		const turn = async (text: string) => {
			number += 1
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(text)] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === number, 240_000)
			const replies = (await listAllEvents(session.id)).filter((e) => e.type === "agent.message")
			return replies.at(-1)?.content?.[0]?.text ?? ""
		}

		expect(await turn("Note it.")).toContain("Done: ")
		expect(await turn("Run it.")).toContain("from the file tool\nv")
		expect(await turn("Read what it built.")).toContain("built")
		const found = await turn("Find the text files.")
		expect(found).toContain(`${dir}/notes.txt`)
		expect(found).toContain(`${dir}/out.txt`)
		expect(await turn("Search for it.")).toContain(
			`"path":"${dir}/out.txt","line":1,"text":"built"`,
		)
		expect(await turn("Write a changelog and see it.")).toBe("Done: ## 2.0.0")
		expect(await turn("Fail.")).toBe("Done: stderr: no\n[Exit code 3.]")
		expect(await turn("Take too long.")).toBe("Done: [Stopped after 1 seconds.]")
		expect(await turn("Script it.")).toContain("scripted")

		expect(await turn("Leave a mark outside.")).toBe("Done: left")
		const results = (await listAllEvents(session.id)).filter((e) => e.type === "agent.tool_result")
		const ended = (text: string) =>
			results.find((e) => e.content?.some((block) => block.text?.includes(text)))
		expect(results[0]?.machine).toBeUndefined()
		expect(results.slice(1).every((e) => Date.parse(e.machine?.started_at ?? "") > 0)).toBe(true)
		const failed = ended("[Exit code 3.]")
		expect([failed?.is_error, typeof failed?.machine?.duration_ms]).toEqual([true, "number"])
		expect(ended("[Stopped after 1 seconds.]")?.machine?.duration_ms).toBeGreaterThanOrEqual(1000)
		expect(ended("scripted")?.machine?.duration_ms).toBeGreaterThanOrEqual(1000)
		const logged = (line: string) => loggedAbout(workerLogs, line, session.id)
		const within = async (ms: number, line: string) => {
			const deadline = Date.now() + ms
			while (!logged(line) && Date.now() < deadline) {
				await sleep(250)
			}
			return logged(line)
		}
		expect(await within(120_000, "Machine asleep")).toBe(true)
		const starts = () =>
			stripAnsi(workerLogs.join(""))
				.split("\n")
				.filter(
					(entry, index, lines) =>
						/workspace\.machine\.(?:started|restored)/u.test(entry) &&
						`${entry}${lines[index + 1] ?? ""}`.includes(session.id),
				).length
		const before = starts()
		expect(before).toBeGreaterThan(0)
		await turn("Only talk.")
		expect((await outputsAt(session.id, number)).files).toMatchObject([{ filename: "kept.txt" }])
		expect(starts()).toBe(before)
		expect(await turn("Is it still there?")).toBe("Done: built\n## 2.0.0\nkept output\n0")

		const archived = await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })
		expect(archived.status).toBe(200)
		expect(await within(60_000, "Machine removed")).toBe(true)
	}, 900_000)

	const firstCommand = async (session: string, turn: number) => {
		const sent = Date.now()
		expect(
			(
				await apiJson(`/v1/sessions/${session}/events`, {
					method: "POST",
					body: { events: [userMessage(`Count them ${turn}.`)] },
				})
			).status,
		).toBe(200)
		await waitForSession(session, (s) => s.status === "idle" && s.turn === turn, 300_000)
		const result = (await listAllEvents(session))
			.filter((event) => event.type === "agent.tool_result")
			.at(-1)
		expect(result?.content?.[0]?.text?.trim().split("\n").at(-1)).toBe("10")
		return Date.parse(result?.processed_at ?? "") - sent
	}

	it("starts the cloud machine before command arguments finish and never runs an interrupted call", async () => {
		const { id } = await createSession()
		const release = Promise.withResolvers<void>()
		const streaming = Promise.withResolvers<void>()
		fakeOpenAI.setHandler(() => ({
			kind: "tool_call",
			name: "bash",
			arguments: { command: "echo cancelled" },
			beforeArguments: () => {
				streaming.resolve()
				return release.promise
			},
		}))
		try {
			const send = async (
				event: ReturnType<typeof userMessage> | { readonly type: "user.interrupt" },
			) => {
				const result = await apiJson(`/v1/sessions/${id}/events`, {
					method: "POST",
					body: { events: [event] },
				})
				expect(result.status).toBe(200)
			}
			await send(userMessage("Start a command."))
			await streaming.promise
			await expect
				.poll(() => loggedAbout(workerLogs, "workspace.machine.started", id), { timeout: 45_000 })
				.toBe(true)
			await send({ type: "user.interrupt" })
			await waitForSession(id, (s) => s.status === "idle", 45_000)
			expect(
				(await listAllEvents(id)).filter((event) => event.type === "agent.tool_result"),
			).toEqual([])
		} finally {
			release.resolve()
		}
	}, 90_000)

	it("runs one streamed command with and without cloud prewarming", async () => {
		const source = await apiJson<{ readonly model: { readonly id: string } }>(
			`/v1/agents/${agentId}`,
		)
		const run = async (mode: "on_tool_call" | "never") => {
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: `Warm ${mode}`,
				model: source.body.model,
				tools: [{ type: "agent_toolset", prewarm: mode }],
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			let released = 0
			const beforeArguments = async () => {
				await sleep(500)
				released = Date.now()
			}
			fakeOpenAI.setHandler((req) =>
				req.toolOutputs.length === 0
					? { kind: "tool_call", name: "bash", arguments: { command: "echo 10" }, beforeArguments }
					: { kind: "reply", text: "Done" },
			)
			const sent = Date.now()
			const elapsed = await firstCommand(session.id, 1)
			expect(released).toBeGreaterThan(sent)
			process.stderr.write(
				`prewarm ${mode}: first command ${elapsed} ms, ${sent + elapsed - released} ms after arguments\n`,
			)
			expect(
				(await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })).status,
			).toBe(200)
		}
		await run("never")
		await run("on_tool_call")
	}, 300_000)

	it("times a ten-package environment's first command for a new layer, a restored machine and a woken one", async () => {
		const packages = [
			"is-number@7.0.0",
			"left-pad@1.3.0",
			"ms@2.1.3",
			"kleur@4.1.5",
			"picocolors@1.1.1",
			"nanoid@5.0.9",
			"dotenv@16.4.7",
			"semver@7.6.3",
			"minimist@1.2.8",
			"uuid@11.0.3",
		]
		const count =
			"ls $(npm root -g) | grep -cE '^(is-number|left-pad|ms|kleur|picocolors|nanoid|dotenv|semver|minimist|uuid)$'"
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? { kind: "tool_call", name: "bash", arguments: { command: count } }
				: { kind: "reply", text: `Done: ${req.toolOutputs.at(-1) ?? ""}` },
		)
		const environment = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Workerd Ten Packages",
			config: { type: "cloud", packages: { npm: packages } },
		})
		const sessionOn = () =>
			createResource<SessionResource>("/v1/sessions", {
				agent: agentId,
				environment_id: environment.id,
			})

		const built = await firstCommand((await sessionOn()).id, 1)
		const restored = await sessionOn()
		const cold = await firstCommand(restored.id, 1)
		const asleep = () => loggedAbout(workerLogs, "Machine asleep", restored.id)
		const deadline = Date.now() + 180_000
		while (!asleep() && Date.now() < deadline) {
			await sleep(250)
		}
		expect(asleep()).toBe(true)
		const woken = await firstCommand(restored.id, 2)
		process.stderr.write(
			`first command: ${built} ms building the layer, ${cold} ms on a restored machine, ${woken} ms after sleep\n`,
		)
		const budget = machineStartBudgets()
		expect(cold).toBeLessThanOrEqual(budget.first_command_cold_budget_ms)
		expect(woken).toBeLessThanOrEqual(budget.first_command_after_sleep_budget_ms)
	}, 900_000)

	it("holds a machine to the hosts its environment allows", async () => {
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? {
						kind: "tool_call",
						name: "bash",
						arguments: {
							command:
								"curl -fsS -m 5 -o /dev/null https://example.org 2>/dev/null && echo reached || echo refused",
						},
					}
				: { kind: "reply", text: `Done: ${req.toolOutputs.at(-1) ?? ""}` },
		)
		const limited = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Workerd Limited Env",
			config: {
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: ["github.com"],
					allow_mcp_servers: false,
					allow_package_managers: false,
				},
			},
		})
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: limited.id,
		})
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage("Reach out.")] },
		})
		expect(sent.status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
		const reply = (await listAllEvents(session.id)).findLast((e) => e.type === "agent.message")
		expect(reply?.content?.[0]?.text).toBe("Done: refused")
		const archived = await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })
		expect(archived.status).toBe(200)
	}, 300_000)

	it("holds the machine already running to a network its environment tightens, from the next request", async () => {
		fakeOpenAI.setHandler((req) => {
			const command = { "Start it.": "echo alive > /tmp/alive && echo up" }[req.lastUserText]
			const reach =
				"cat /tmp/alive; curl -fsS -m 5 -o /dev/null https://example.org 2>/dev/null && echo reached || echo refused"
			return req.toolOutputs.length > 0
				? { kind: "reply", text: `Done: ${req.toolOutputs.at(-1) ?? ""}` }
				: command !== undefined
					? { kind: "tool_call", name: "bash", arguments: { command } }
					: req.lastUserText === "Reach out."
						? { kind: "tool_call", name: "bash", arguments: { command: reach } }
						: { kind: "reply", text: "Nothing to run." }
		})
		const environment = await createResource<{ readonly id: string; readonly version: number }>(
			"/v1/environments",
			{ name: "Workerd Tightened Env" },
		)
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environment.id,
		})
		let number = 0
		const turn = async (text: string) => {
			number += 1
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === number, 240_000)
			return (await listAllEvents(session.id)).findLast((e) => e.type === "agent.message")
				?.content?.[0]?.text
		}
		expect(await turn("Start it.")).toBe("Done: up")
		const tightened = await apiJson(`/v1/environments/${environment.id}`, {
			method: "POST",
			body: {
				version: environment.version,
				config: {
					type: "cloud",
					networking: {
						type: "limited",
						allowed_hosts: [],
						allow_mcp_servers: false,
						allow_package_managers: false,
					},
				},
			},
		})
		expect(tightened.status).toBe(200)
		const started = Date.now()
		expect(await turn("Reach out.")).toBe("Done: alive\nrefused")
		expect(Date.now() - started).toBeLessThan(60_000)
		const archived = await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })
		expect(archived.status).toBe(200)
	}, 600_000)

	it("routes the machine's requests in a credential's scope to its vault, and refuses them once it or its vault is archived", async () => {
		const scoped = "credentials.checkfu.example"
		const archivedVaultHost = "vault-archive.checkfu.example"
		const commands = new Map([
			["Reach the scope.", reach(scoped)],
			["Reach the archived vault.", reach(archivedVaultHost)],
			["Fetch the repository.", "git -C /workspace/api fetch -q origin && echo fetched"],
		])
		fakeOpenAI.setHandler((req) => {
			const command = commands.get(req.lastUserText)
			return req.toolOutputs.length > 0 || command === undefined
				? { kind: "reply", text: `Done: ${req.toolOutputs.at(-1) ?? ""}` }
				: { kind: "tool_call", name: "bash", arguments: { command } }
		})
		const token = "tok_machine_SECRET_do_not_leak"
		const credentialIn = (vaultId: string, target: string) =>
			createResource<{ readonly id: string }>(`/v1/vaults/${vaultId}/credentials`, {
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [target] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
		const vault = await createResource<{ readonly id: string }>("/v1/vaults", {
			display_name: "machine",
		})
		const other = await createResource<{ readonly id: string }>("/v1/vaults", {
			display_name: "machine, archived later",
		})
		const inScope = await credentialIn(vault.id, `https://${scoped}/api`)
		const elsewhere = await credentialIn(vault.id, "https://github.com/acme/other")
		const inArchivedVault = await credentialIn(other.id, `https://${archivedVaultHost}/api`)
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			vault_ids: [vault.id, other.id],
			initial_events: [userMessage("Reach the scope.")],
			machine_credentials: [
				{ credential_id: inScope.id },
				{ credential_id: elsewhere.id },
				{ credential_id: inArchivedVault.id },
			],
			resources: [
				{
					type: "github_repository",
					url: "https://github.com/acme/api",
					mount_path: "/workspace/api",
					authorization_token: TEST_GITHUB_TOKEN,
				},
			],
		})
		const lastReply = async () =>
			(await listAllEvents(session.id)).findLast((event) => event.type === "agent.message")
				?.content?.[0]?.text ?? ""
		let number = 1
		const turn = async (text: string) => {
			number += 1
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(text)] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === number, 240_000)
			return lastReply()
		}

		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
		const reached = await lastReply()
		expect(reached).toContain("status=502")
		expect(reached).toContain(`The credential ${inScope.id} was added`)

		const before = fakeGitHub.requests.length
		expect(await turn("Fetch the repository.")).toContain("fetched")
		const fetched = fakeGitHub.requests.slice(before)
		expect(fetched.length).toBeGreaterThan(0)
		expect(fetched.map(({ credentialHeader }) => credentialHeader)).toEqual(
			fetched.map(() => undefined),
		)
		expect(fetched.map(({ authorization }) => authorization)).toEqual(
			fetched.map(() => `Basic ${btoa(`x-access-token:${TEST_GITHUB_TOKEN}`)}`),
		)

		const archived = await apiJson(`/v1/vaults/${vault.id}/credentials/${inScope.id}/archive`, {
			method: "POST",
		})
		expect(archived.status).toBe(200)
		const refused = await turn("Reach the scope.")
		expect(refused).toContain("status=403")
		expect(refused).toContain("archived or deleted")
		expect(refused).not.toContain("was added")

		const vaultArchived = await apiJson(`/v1/vaults/${other.id}/archive`, { method: "POST" })
		expect(vaultArchived.status).toBe(200)
		const vaultRefused = await turn("Reach the archived vault.")
		expect(vaultRefused).toContain("status=403")
		expect(vaultRefused).toContain("archived or deleted")

		const seen = [
			JSON.stringify(await listAllEvents(session.id)),
			stripAnsi(workerLogs.join("")),
		].join("\n")
		expect(seen).not.toContain(token)
		const done = await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })
		expect(done.status).toBe(200)
	}, 900_000)

	it("runs a turn without a repository that could not be cloned, and records why", async () => {
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length > 0
				? { kind: "reply", text: `Seen: ${req.toolOutputs.at(-1) ?? ""}` }
				: {
						kind: "tool_call",
						name: "bash",
						arguments: {
							command:
								req.lastUserText === "Fetch the API."
									? "git -C /workspace/api fetch -q origin && echo fetched"
									: "ls /workspace",
						},
					},
		)
		const session = await createResource<
			SessionResource & {
				readonly resources: ReadonlyArray<{ readonly id: string; readonly mount_path: string }>
			}
		>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			initial_events: [userMessage("List the workspace.")],
			resources: [
				{
					type: "github_repository",
					url: "https://github.com/acme/api",
					mount_path: "/workspace/api",
					authorization_token: TEST_GITHUB_TOKEN,
				},
				{
					type: "github_repository",
					url: "https://github.com/acme/missing",
					mount_path: "/workspace/missing",
					authorization_token: TEST_GITHUB_TOKEN,
				},
			],
		})
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
		const events = await listAllEvents(session.id)
		const missing = session.resources.find(({ mount_path }) => mount_path === "/workspace/missing")
		expect(events.filter((event) => event.type === "session.error").map((e) => e.error)).toEqual([
			expect.objectContaining({
				type: "repository_unavailable",
				resource_id: missing?.id,
				retry_status: { type: "retrying" },
			}),
		])
		expect(events.findLast((event) => event.type === "session.status_idle")?.stop_reason).toEqual({
			type: "end_turn",
		})
		const reply = events.findLast((event) => event.type === "agent.message")?.content?.[0]?.text
		expect(reply).toContain("api")
		expect(reply).not.toContain("missing")

		const fork = await createResource<{
			readonly id: string
			readonly resources: ReadonlyArray<{ readonly id: string; readonly mount_path: string }>
		}>(`/v1/sessions/${session.id}/fork`, {})
		const requestsBefore = fakeGitHub.requests.length
		expect(await replyAfterTurn(fork.id, "List it again.", 2)).toContain("api")
		expect(fakeGitHub.requests.slice(requestsBefore)).toEqual([])
		const withoutToken = (await listAllEvents(fork.id)).flatMap((event) =>
			event.type === "session.error" && event.error?.message?.includes("has no token")
				? [event.error]
				: [],
		)
		expect(withoutToken).toEqual([
			expect.objectContaining({ type: "repository_unavailable", resource_id: missing?.id }),
		])
		const cloned = fork.resources.find(({ mount_path }) => mount_path === "/workspace/api")
		const given = await apiJson(`/v1/sessions/${fork.id}/resources/${cloned?.id}`, {
			method: "POST",
			body: { authorization_token: TEST_GITHUB_TOKEN },
		})
		expect(given.status).toBe(200)
		expect(await replyAfterTurn(fork.id, "Fetch the API.", 3)).toContain("fetched")
		const done = await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })
		expect(done.status).toBe(200)
	}, 600_000)

	it("clones a repository mounted without a token through the machine credential for it, and keeps read-only and own-token mounts to their rules", async () => {
		const commands = new Map([
			["Read the keys.", "cat /workspace/secret/KEYS.md"],
			[
				"Push the keys.",
				"cd /workspace/secret && git -c user.name=a -c user.email=a@example.com commit -q --allow-empty -m change && git push -q origin HEAD:main 2>&1; echo pushed=$?",
			],
			["Fetch the API.", "git -C /workspace/api fetch -q origin && echo fetched"],
		])
		fakeOpenAI.setHandler((req) => {
			const command = commands.get(req.lastUserText)
			return req.toolOutputs.length > 0 || command === undefined
				? { kind: "reply", text: `Done: ${req.toolOutputs.at(-1) ?? ""}` }
				: { kind: "tool_call", name: "bash", arguments: { command } }
		})
		const vault = await createResource<{ readonly id: string }>("/v1/vaults", {
			display_name: "repositories",
		})
		const repositoryCredential = (repository: string, token: string) =>
			createResource<{ readonly id: string }>(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [`https://github.com/${repository}`] },
					send: { type: "basic", username: "x-access-token", password: "{token}" },
					token,
				},
			})
		const secret = await repositoryCredential("acme/secret", "ghp_another_token")
		const api = await repositoryCredential("acme/api", "ghp_not_the_mount_token")
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			vault_ids: [vault.id],
			machine_credentials: [{ credential_id: secret.id }, { credential_id: api.id }],
			resources: [
				{
					type: "github_repository",
					url: "https://github.com/acme/secret.git",
					mount_path: "/workspace/secret",
					access: "read_only",
				},
				{
					type: "github_repository",
					url: "https://github.com/acme/api",
					mount_path: "/workspace/api",
					authorization_token: TEST_GITHUB_TOKEN,
				},
			],
		})
		const toSecret = () =>
			fakeGitHub.requests.filter(({ path }) => path.startsWith("/acme/secret/"))
		const before = fakeGitHub.requests.length

		expect(await replyAfterTurn(session.id, "Read the keys.", 1)).toContain("do not read")
		const cloned = toSecret()
		expect(cloned.length).toBeGreaterThan(0)
		expect(
			cloned.map(({ authorization, credentialHeader }) => [authorization, credentialHeader]),
		).toEqual(cloned.map(() => [`Basic ${btoa("x-access-token:ghp_another_token")}`, undefined]))

		const pushed = await replyAfterTurn(session.id, "Push the keys.", 2)
		expect(pushed).toContain("403")
		expect(pushed).not.toContain("pushed=0")
		expect(toSecret().filter(({ path }) => path.endsWith("/git-receive-pack"))).toEqual([])

		const beforeFetch = fakeGitHub.requests.length
		expect(await replyAfterTurn(session.id, "Fetch the API.", 3)).toContain("fetched")
		const fetched = fakeGitHub.requests
			.slice(beforeFetch)
			.filter(({ path }) => path.startsWith("/acme/api/"))
		expect(fetched.length).toBeGreaterThan(0)
		expect(fetched.map(({ authorization }) => authorization)).toEqual(
			fetched.map(() => `Basic ${btoa(`x-access-token:${TEST_GITHUB_TOKEN}`)}`),
		)
		expect(
			fakeGitHub.requests
				.slice(before)
				.filter(({ authorization }) => authorization?.includes(btoa("x-access-token:ghp_not"))),
		).toEqual([])

		const seen = [
			JSON.stringify(await listAllEvents(session.id)),
			stripAnsi(workerLogs.join("")),
		].join("\n")
		expect(seen).not.toContain("ghp_another_token")
		const done = await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })
		expect(done.status).toBe(200)
	}, 900_000)

	it("stops a command when its turn is interrupted, so the next turn is not kept waiting", async () => {
		const counting = "while true; do date >> /workspace/ticks; sleep 0.2; done"
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length > 0
				? { kind: "reply", text: `Done: ${req.toolOutputs.at(-1) ?? ""}` }
				: req.lastUserText === "Start the machine."
					? { kind: "tool_call", name: "bash", arguments: { command: "echo up" } }
					: req.lastUserText === "Count."
						? { kind: "tool_call", name: "bash", arguments: { command: counting, timeout: 600 } }
						: {
								kind: "tool_call",
								name: "bash",
								arguments: {
									command:
										'a=$(wc -l < /workspace/ticks); sleep 1; b=$(wc -l < /workspace/ticks); [ "$a" -gt 0 ] && [ "$a" = "$b" ] && echo stopped',
								},
							},
		)
		const session = await createSession()
		const send = (events: ReadonlyArray<unknown>) =>
			apiJson(`/v1/sessions/${session.id}/events`, { method: "POST", body: { events } })
		expect((await send([userMessage("Start the machine.")])).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
		expect((await send([userMessage("Count.")])).status).toBe(200)
		await fakeOpenAI.waitForRequest((req) => req.lastUserText === "Count.")
		await sleep(3000)
		const interruptedAt = Date.now()
		expect((await send([{ type: "user.interrupt" }])).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2, 60_000)
		expect((await send([userMessage("Is it still counting?")])).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 3, 60_000)
		expect(Date.now() - interruptedAt).toBeLessThan(60_000)
		const reply = (await listAllEvents(session.id)).findLast((e) => e.type === "agent.message")
		expect(reply?.content?.[0]?.text).toBe("Done: stopped")
		const archived = await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })
		expect(archived.status).toBe(200)
	}, 300_000)

	it("stops a running turn when the session is archived", async () => {
		const holdPrompt = "hold-for-archive"

		fakeOpenAI.setHandler((req) => {
			if (req.lastUserText === holdPrompt) {
				return { kind: "hold" }
			}
			return { kind: "reply", text: "unexpected" }
		})

		const session = await createSession()

		const startRes = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [{ type: "user.message", content: [{ type: "text", text: holdPrompt }] }],
			},
		})
		expect(startRes.status).toBe(200)

		const heldRequest = await fakeOpenAI.waitForRequest((req) => req.lastUserText === holdPrompt)

		const archiveRes = await apiFetch(`/v1/sessions/${session.id}/archive`, {
			method: "POST",
		})
		const archiveRaw = await archiveRes.text()
		const archived =
			archiveRes.status === 200
				? parseResponseJson<SessionResource>(
						"POST",
						`/v1/sessions/${session.id}/archive`,
						archiveRes.status,
						archiveRaw,
					)
				: archiveRes.status === 202
					? await waitForSession(
							session.id,
							(s) => s.status === "terminated" && s.archived_at !== null,
						)
					: (() => {
							throw new Error(
								`POST /v1/sessions/${session.id}/archive failed (status=${archiveRes.status}): ${archiveRaw}`,
							)
						})()
		expect(archived.status).toBe("terminated")
		expect(archived.archived_at).not.toBeNull()

		await Promise.race([
			heldRequest.waitAborted,
			sleep(15_000).then(() => {
				throw new Error("Timed out waiting for held OpenAI request to abort on archive")
			}),
		])

		const events = await listAllEvents(session.id)
		expect(events.map((e) => e.type)).toEqual([
			"user.message",
			"session.status_running",
			"span.model_request_start",
			"span.model_request_end",
			"session.status_terminated",
			"session.archived",
		])
		expect(events.some((e) => e.type === "agent.message")).toBe(false)

		const afterArchive = await apiFetch(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [{ type: "user.message", content: [{ type: "text", text: "after-archive" }] }],
			},
		})
		expect(afterArchive.status).toBe(409)

		const recorded = (message: string) => loggedAbout(workerLogs, message, session.id)
		const discardDeadline = Date.now() + 10_000
		while (!recorded("Workspace discarded") && Date.now() < discardDeadline) {
			await sleep(100)
		}
		expect(recorded("Workspace discarded")).toBe(true)
		expect(recorded("Workspace not discarded")).toBe(false)
	}, 30_000)

	it("stores artifact versions in R2, reads them back, and removes them on delete", async () => {
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]).toString("base64")
		const created = await apiJson<{
			readonly id: string
			readonly version: number
			readonly files: ReadonlyArray<{
				readonly path: string
				readonly content_type: string
				readonly sha256: string
			}>
		}>("/v1/artifacts", {
			method: "POST",
			body: {
				name: "Workerd Artifact",
				files: [
					{ path: "index.html", content: "<h1>one</h1>" },
					{ path: "img/dot.png", content: png, encoding: "base64" },
				],
			},
		})
		expect(created.status).toBe(201)
		expect(created.body.version).toBe(1)
		expect(created.body.files).toMatchObject([
			{ path: "img/dot.png", content_type: "image/png" },
			{ path: "index.html", content_type: "text/html" },
		])
		const id = created.body.id
		const bucket = artifactBucketName(workerStage)
		const storedBlob = () =>
			localR2(
				baseUrl,
				"GET",
				bucket,
				`artifacts/default/${id}/blobs/${created.body.files[0]?.sha256 ?? ""}`,
			)
		expect((await storedBlob()).status).toBe(200)

		const addVersion = (version: number, files: ReadonlyArray<Record<string, string>>) =>
			apiJson<{ readonly version: number }>(`/v1/artifacts/${id}/versions`, {
				method: "POST",
				body: { version, files },
			})
		const dot = { path: "img/dot.png", content: png, encoding: "base64" }
		const added = await addVersion(1, [{ path: "index.html", content: "<h1>two</h1>" }, dot])
		expect(added.status).toBe(201)
		expect(added.body.version).toBe(2)
		const third = await addVersion(2, [{ path: "about.html", content: "<h1>three</h1>" }, dot])
		expect(third.status).toBe(201)
		expect(third.body.version).toBe(3)

		const racing = await Promise.all(
			["left", "right"].map((side) =>
				addVersion(3, [{ path: `${side}.html`, content: side }, dot]),
			),
		)
		expect(racing.map((response) => response.status).toSorted((a, b) => a - b)).toEqual([201, 409])
		const winner = racing[0]?.status === 201 ? "left" : "right"
		const loser = winner === "left" ? "right" : "left"

		const file = (version: number, path: string) =>
			apiJson<{ readonly encoding: string; readonly content: string }>(
				`/v1/artifacts/${id}/versions/${version}/file?file=${encodeURIComponent(path)}`,
			)
		expect((await file(1, "index.html")).body).toMatchObject({
			encoding: "utf8",
			content: "<h1>one</h1>",
		})
		for (const version of [1, 2, 3, 4]) {
			expect((await file(version, "img/dot.png")).body).toMatchObject({
				encoding: "base64",
				content: png,
			})
		}
		expect((await file(2, "index.html")).body).toMatchObject({ content: "<h1>two</h1>" })
		expect((await file(3, "about.html")).body).toMatchObject({ content: "<h1>three</h1>" })
		expect((await file(3, "index.html")).status).toBe(404)
		expect((await file(4, `${winner}.html`)).body).toMatchObject({ content: winner })
		expect((await file(4, `${loser}.html`)).status).toBe(404)
		expect((await apiFetch(`/v1/artifacts/${id}/versions/5`)).status).toBe(404)

		const head = await apiJson<{ readonly version: number; readonly file_count: number }>(
			`/v1/artifacts/${id}`,
		)
		expect(head.body).toMatchObject({ version: 4, file_count: 2 })
		const listedArtifactIds = async () => {
			const res = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				"/v1/artifacts?limit=100",
			)
			expect(res.status).toBe(200)
			return res.body.data.map((artifact) => artifact.id)
		}
		const deadline = Date.now() + 20_000
		while (!(await listedArtifactIds()).includes(id) && Date.now() < deadline) {
			await sleep(200)
		}
		expect(await listedArtifactIds()).toContain(id)

		const deleted = await apiFetch(`/v1/artifacts/${id}`, { method: "DELETE" })
		expect(deleted.status).toBe(200)
		const gone = Date.now() + 20_000
		while ((await listedArtifactIds()).includes(id) && Date.now() < gone) {
			await sleep(200)
		}
		expect(await listedArtifactIds()).not.toContain(id)
		expect((await apiFetch(`/v1/artifacts/${id}`)).status).toBe(404)
		expect((await file(1, "index.html")).status).toBe(404)
		expect((await storedBlob()).status).toBe(404)
		expect((await apiFetch(`/v1/artifacts/${id}`, { method: "DELETE" })).status).toBe(200)
	}, 60_000)

	it("manages webhooks, rotates signing secrets, records deliveries in Durable Object SQLite, and fans out lifecycle events", async () => {
		interface WebhookBody {
			readonly id: string
			readonly status: string
			readonly secret_revision: number
			readonly previous_secret_expires_at: string | null
			readonly signing_secret?: string
		}
		interface DeliveryBody {
			readonly id: string
			readonly event_type: string
			readonly status: string
			readonly last_outcome: string | null
		}

		const badUrl = await apiFetch("/v1/webhooks", {
			method: "POST",
			body: { url: "http://127.0.0.1/hook", event_types: ["*"] },
		})
		expect(badUrl.status).toBe(400)

		const created = await apiJson<WebhookBody>("/v1/webhooks", {
			method: "POST",
			body: {
				url: "https://127.0.0.1.nip.io/workerd-webhook",
				description: "Workerd webhook test",
				event_types: ["agent.created"],
			},
		})
		expect(created.status).toBe(201)
		expect(created.body.status).toBe("active")
		expect(created.body.secret_revision).toBe(1)
		expect(created.body.signing_secret?.startsWith("whsec_")).toBe(true)
		const webhookId = created.body.id

		const page = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
			"/v1/webhooks?limit=100",
		)
		expect(page.status).toBe(200)
		expect(page.body.data.map((item) => item.id)).toContain(webhookId)

		const rotated = await apiJson<WebhookBody>(`/v1/webhooks/${webhookId}/rotate_secret`, {
			method: "POST",
		})
		expect(rotated.status).toBe(200)
		expect(rotated.body.secret_revision).toBe(2)
		expect(rotated.body.previous_secret_expires_at).not.toBeNull()
		expect(rotated.body.signing_secret?.startsWith("whsec_")).toBe(true)
		expect(rotated.body.signing_secret).not.toBe(created.body.signing_secret)

		const testDelivery = await apiJson<DeliveryBody>(`/v1/webhooks/${webhookId}/test`, {
			method: "POST",
		})
		expect(testDelivery.status).toBe(201)
		expect(testDelivery.body.event_type).toBe("webhook.test")

		// In local Alchemy workerd without CHECKFU_WEBHOOK_EGRESS_URL, direct delivery fails
		// closed as a sender configuration error without degrading endpoint health.
		const localEgressDeadline = Date.now() + 15_000
		let fetchedDelivery = await apiJson<DeliveryBody>(
			`/v1/webhooks/${webhookId}/deliveries/${testDelivery.body.id}`,
		)
		while (fetchedDelivery.body.status === "pending" && Date.now() < localEgressDeadline) {
			await sleep(150)
			fetchedDelivery = await apiJson<DeliveryBody>(
				`/v1/webhooks/${webhookId}/deliveries/${testDelivery.body.id}`,
			)
		}
		expect(fetchedDelivery.status).toBe(200)
		expect(fetchedDelivery.body.id).toBe(testDelivery.body.id)
		expect(fetchedDelivery.body.status).toBe("failed")
		expect(fetchedDelivery.body.last_outcome).toBe("network_error")

		const afterLocalRefusal = await apiJson<
			WebhookBody & {
				readonly consecutive_failures: number
				readonly last_failure_at: string | null
			}
		>(`/v1/webhooks/${webhookId}`)
		expect(afterLocalRefusal.status).toBe(200)
		expect(afterLocalRefusal.body.status).toBe("active")
		expect(afterLocalRefusal.body.consecutive_failures).toBe(0)
		expect(afterLocalRefusal.body.last_failure_at).toBeNull()

		const triggeredAgent = await apiJson<{ readonly id: string }>("/v1/agents", {
			method: "POST",
			body: { name: "Webhook Fanout Agent", model: TEST_MODEL },
		})
		expect(triggeredAgent.status).toBe(201)

		const deliveryDeadline = Date.now() + 15_000
		let eventTypes: ReadonlyArray<string> = []
		while (!eventTypes.includes("agent.created") && Date.now() < deliveryDeadline) {
			const deliveriesPage = await apiJson<{ readonly data: ReadonlyArray<DeliveryBody> }>(
				`/v1/webhooks/${webhookId}/deliveries?limit=50`,
			)
			expect(deliveriesPage.status).toBe(200)
			eventTypes = deliveriesPage.body.data.map((item) => item.event_type)
			if (!eventTypes.includes("agent.created")) {
				await sleep(150)
			}
		}
		expect(eventTypes).toContain("webhook.test")
		expect(eventTypes).toContain("agent.created")

		const paused = await apiJson<WebhookBody>(`/v1/webhooks/${webhookId}/pause`, {
			method: "POST",
		})
		expect(paused.status).toBe(200)
		expect(paused.body.status).toBe("paused")

		const resumed = await apiJson<WebhookBody>(`/v1/webhooks/${webhookId}/resume`, {
			method: "POST",
		})
		expect(resumed.status).toBe(200)
		expect(resumed.body.status).toBe("active")

		const deleted = await apiFetch(`/v1/webhooks/${webhookId}`, { method: "DELETE" })
		expect(deleted.status).toBe(200)
		expect((await apiFetch(`/v1/webhooks/${webhookId}`)).status).toBe(404)
	}, 30_000)

	it(
		"calls MCP servers from scripts and, once found, directly, keeping the credential in its connection",
		{ timeout: 120_000, tags: ["acceptance"] },
		async () => {
			const token = "tok/mcp+SECRET&workerd=1"
			const secure = await startFakeMcpServer([token], { stateful: true })
			const open = await startFakeMcpServer(null, { modern: true })
			try {
				const agent = await createResource<{ readonly id: string }>("/v1/agents", {
					name: "MCP Agent",
					model: TEST_MODEL,
					mcp_servers: [
						{ type: "url", name: "secure", url: secure.url },
						{ type: "url", name: "open", url: open.url },
					],
					tools: ["secure", "open"].map((mcp_server_name) => ({
						type: "mcp_toolset",
						mcp_server_name,
						default_config: { permission_policy: { type: "always_allow" } },
					})),
				})
				const vaults = await Promise.all(
					[0, 1].map(() =>
						createResource<{ readonly id: string }>("/v1/vaults", { display_name: "mcp" }),
					),
				)
				const credentials = await Promise.all(
					vaults.map((vault) =>
						createResource<{ readonly id: string }>(`/v1/vaults/${vault.id}/credentials`, {
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: [secure.url] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token,
							},
						}),
					),
				)
				const vault_ids = vaults.map((vault) => vault.id)
				const ambiguous = await apiFetch("/v1/sessions", {
					method: "POST",
					body: { agent: agent.id, environment_id: environmentId, vault_ids },
				})
				expect(ambiguous.status).toBe(400)
				expect(await ambiguous.text()).toContain(String.raw`\"secure\"`)

				const script =
					'const leaked = await tools.mcp__secure__leak({}); const echoed = await tools.mcp__open__echo({ text: "from-script" }); return [JSON.stringify(leaked), echoed].join(" ");'
				fakeOpenAI.setHandler((req) => {
					switch (req.toolOutputs.length) {
						case 0:
							return {
								kind: "tool_call",
								name: "mcp__open__echo",
								arguments: { text: "too-early" },
							}
						case 1:
							return { kind: "tool_call", name: "codemode", arguments: { code: script } }
						case 2:
							return { kind: "tool_call", name: "tool_search", arguments: { query: "echo" } }
						case 3:
							return { kind: "tool_call", name: "mcp__open__echo", arguments: { text: "direct" } }
						default:
							return { kind: "reply", text: "Done." }
					}
				})
				const run = async () => {
					const session = await createResource<
						SessionResource & { mcp_server_credentials: unknown }
					>("/v1/sessions", {
						agent: agent.id,
						environment_id: environmentId,
						vault_ids,
						mcp_server_credentials: [
							{ mcp_server_name: "secure", credential_id: credentials[1]?.id },
						],
					})
					expect(session.mcp_server_credentials).toEqual([
						{
							mcp_server_name: "secure",
							credential_id: credentials[1]?.id,
							vault_id: vaults[1]?.id,
						},
					])
					const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
						method: "POST",
						body: {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "Use the tools." }] },
							],
						},
					})
					expect(sent.status).toBe(200)
					await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 60_000)
					return { session, events: await listAllEvents(session.id) }
				}

				const first = await run()
				const second = await run()

				expect(secure.calls.map((call) => [call.tool, call.token])).toEqual([
					["leak", token],
					["leak", token],
				])
				const upstreamSessions = secure.calls.map((call) => call.session)
				expect(new Set(upstreamSessions).size).toBe(2)
				expect(open.calls.map((call) => [call.arguments, call.token])).toEqual([
					[{ text: "from-script" }, undefined],
					[{ text: "direct" }, undefined],
					[{ text: "from-script" }, undefined],
					[{ text: "direct" }, undefined],
				])

				const { events } = first
				const mcpUses = events.filter((e) => e.type === "agent.mcp_tool_use")
				expect(mcpUses.map((e) => [e.mcp_server_name, e.name])).toEqual([
					["open", "echo"],
					["open", "echo"],
				])
				expect(mcpUses.map((e) => e.input)).toEqual([{ text: "too-early" }, { text: "direct" }])
				for (const use of mcpUses) {
					expect(
						toolUseOf(toolUseIdFromEvent(first.session.id, use.tool_use_id ?? "")),
					).toBeDefined()
				}
				const mcpResults = events.filter((e) => e.type === "agent.mcp_tool_result")
				expect(
					mcpResults.map((e) => e.tool_use_id).toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
				).toEqual(
					mcpUses.map((e) => e.tool_use_id).toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
				)
				expect(mcpResults.find((e) => e.tool_use_id === mcpUses[0]?.tool_use_id)?.is_error).toBe(
					true,
				)
				expect(mcpResults.find((e) => e.tool_use_id === mcpUses[1]?.tool_use_id)?.is_error).toBe(
					false,
				)

				const visible = JSON.stringify([first, second, workerLogs])
				for (const form of [
					token,
					encodeURIComponent(token),
					new URLSearchParams({ s: token }).toString().slice(2),
					JSON.stringify(token).slice(1, -1),
				]) {
					expect(visible).not.toContain(form)
				}
				expect(visible).toContain("[redacted]")
			} finally {
				await secure.close()
				await open.close()
			}
		},
	)

	it(
		"sends a session's server nothing with a credential once its archive, its delete or its vault's archive has answered",
		{ timeout: 240_000, tags: ["acceptance"] },
		async () => {
			const token = "tok-revoked-workerd-secret-1"
			const secure = await startFakeMcpServer([token])
			try {
				const agent = await createResource<{ readonly id: string }>("/v1/agents", {
					name: "Revoked MCP Agent",
					model: TEST_MODEL,
					mcp_servers: [{ type: "url", name: "secure", url: secure.url }],
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "secure",
							default_config: { permission_policy: { type: "always_allow" } },
						},
					],
				})
				const script =
					'try { return await tools.mcp__secure__echo({ text: "hi" }) } catch (e) { return String(e) }'
				const revocations: ReadonlyArray<
					(vaultId: string, credentialId: string) => readonly [string, string]
				> = [
					(vaultId, credentialId) => [
						"POST",
						`/v1/vaults/${vaultId}/credentials/${credentialId}/archive`,
					],
					(vaultId, credentialId) => [
						"DELETE",
						`/v1/vaults/${vaultId}/credentials/${credentialId}`,
					],
					(vaultId) => ["POST", `/v1/vaults/${vaultId}/archive`],
				]
				for (const revoke of revocations) {
					const vault = await createResource<{ readonly id: string }>("/v1/vaults", {
						display_name: "revoked",
					})
					const credential = await createResource<{ readonly id: string }>(
						`/v1/vaults/${vault.id}/credentials`,
						{
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: [secure.url] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token,
							},
						},
					)
					const session = await createResource<SessionResource>("/v1/sessions", {
						agent: agent.id,
						environment_id: environmentId,
						vault_ids: [vault.id],
					})
					const turn = async (number: number) => {
						fakeOpenAI.setHandler(runsScript(script))
						const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
							method: "POST",
							body: {
								events: [{ type: "user.message", content: [{ type: "text", text: "Call it." }] }],
							},
						})
						expect(sent.status).toBe(200)
						await waitForSession(
							session.id,
							(s) => s.status === "idle" && s.turn === number,
							60_000,
						)
						const events = await listAllEvents(session.id)
						const use = events.filter((e) => e.type === "agent.tool_use" && e.name === "codemode")[
							number - 1
						]
						return (
							events
								.find((e) => e.type === "agent.tool_result" && e.tool_use_id === use?.tool_use_id)
								?.content?.map((block) => block.text)
								.join("") ?? ""
						)
					}

					expect(await turn(1)).toContain("echo:hi")
					const authenticated = secure.tokens.filter((sent) => sent === token).length
					expect(authenticated).toBeGreaterThan(0)

					const [method, path] = revoke(vault.id, credential.id)
					expect((await apiJson(path, { method })).status).toBe(200)
					const after = await turn(2)
					expect(after).toContain("archived or deleted")
					expect(after).not.toContain("echo:hi")
					expect(secure.tokens.filter((sent) => sent === token).length).toBe(authenticated)
				}
			} finally {
				await secure.close()
			}
		},
	)

	it("refuses at the session object what changed since admission, keeps one server's trouble to itself, and sends nothing once interrupted", async () => {
		const raw = await startScriptedMcpServer()
		const huge = await startScriptedMcpServer({ pages: 40, pageBytes: 64 * 1024 })
		try {
			const hosts = [raw, huge].map((server) => new URL(server.url).host)
			const environment = await createResource<{ readonly id: string }>("/v1/environments", {
				name: "MCP rules",
				config: limitedTo(hosts),
			})
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Scripted MCP Agent",
				model: TEST_MODEL,
				mcp_servers: [
					{ type: "url", name: "raw", url: raw.url },
					{ type: "url", name: "huge", url: huge.url },
				],
				tools: ["raw", "huge"].map((mcp_server_name) => ({
					type: "mcp_toolset",
					mcp_server_name,
					default_config: { permission_policy: { type: "always_allow" } },
				})),
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			const say = async (text: string) => {
				const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
					method: "POST",
					body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
				})
				expect(sent.status).toBe(200)
			}
			const rules = async (version: number, allowed: ReadonlyArray<string>) => {
				const updated = await apiJson(`/v1/environments/${environment.id}`, {
					method: "POST",
					body: { version, config: limitedTo(allowed) },
				})
				expect(updated.status).toBe(200)
			}
			const scriptResult = async (nth: number) => {
				const events = await listAllEvents(session.id)
				const use = events.filter((e) => e.type === "agent.tool_use" && e.name === "codemode")[nth]
				const result = events.find(
					(e) => e.type === "agent.tool_result" && e.tool_use_id === use?.tool_use_id,
				)
				return result?.content?.map((block) => block.text).join("") ?? ""
			}

			const together = [
				"const settled = await Promise.allSettled([",
				"  tools.mcp__raw__boom({}),",
				'  tools.mcp__raw__echo({ text: "beside", delay_ms: 100 }),',
				"]);",
				"return JSON.stringify(settled.map((one) => one.status === 'fulfilled' ? one.value : String(one.reason)));",
			].join("\n")
			fakeOpenAI.setHandler(runsScript(together))
			await say("Call both.")
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 60_000)
			const both = await scriptResult(0)
			expect(both).toContain("Check the provider before retrying.")
			expect(both).not.toContain("boom failed")
			expect(both).toContain("echo:beside:scripted-1")
			expect(raw.methods.filter((method) => method === "initialize")).toHaveLength(1)
			const pages = huge.methods.filter((method) => method === "tools/list").length
			expect(pages).toBeGreaterThan(1)
			expect(pages).toBeLessThanOrEqual(5)
			expect(huge.methods).not.toContain("tools/call")

			await rules(1, [])
			const before = raw.methods.length
			fakeOpenAI.setHandler(
				runsScript(
					'try { return await tools.mcp__raw__echo({ text: "after" }) } catch (e) { return String(e) }',
				),
			)
			await say("Call again.")
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2, 60_000)
			expect(await scriptResult(1)).toContain("network rules do not allow")
			expect(raw.methods.length).toBe(before)

			await rules(2, hosts)
			raw.expireSessions()
			const release = raw.holdHandshakes()
			fakeOpenAI.setHandler((req) => {
				switch (req.toolOutputs.length) {
					case 0:
						return { kind: "tool_call", name: "tool_search", arguments: { query: "echo" } }
					case 1:
						return { kind: "tool_call", name: "mcp__raw__echo", arguments: { text: "expired" } }
					case 2:
						return { kind: "tool_call", name: "mcp__raw__echo", arguments: { text: "never" } }
					default:
						return { kind: "reply", text: "Done." }
				}
			})
			await say("Call once more.")
			const deadline = Date.now() + 30_000
			while (!raw.methods.slice(before).includes("initialize")) {
				expect(Date.now(), raw.methods.slice(before).join()).toBeLessThan(deadline)
				await sleep(20)
			}
			const interrupted = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.interrupt" }] },
			})
			expect(interrupted.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 3, 60_000)
			release()
			await sleep(500)
			expect(raw.methods.slice(before)).toEqual(["tools/call", "server/discover", "initialize"])
		} finally {
			await raw.close()
			await huge.close()
		}
	}, 180_000)

	it("admits imported OpenAPI tools under network policy and validates the operation after approval", async () => {
		const billingBase = "https://billing.example.com/v1"
		const reportsBase = "https://billing.example.com/reports/v3"
		const document = {
			openapi: "3.1.0",
			info: { title: "Billing", version: "1" },
			servers: [{ url: billingBase }],
			paths: {
				"/invoices/{id}": {
					get: {
						operationId: "getInvoice",
						description: "Read an invoice.",
						parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
						responses: { "200": { description: "Invoice" } },
					},
				},
				"/report": {
					servers: [{ url: reportsBase }],
					get: { operationId: "getReport", responses: { "200": { description: "Report" } } },
				},
			},
		}
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Billing agent",
			model: TEST_MODEL,
			tools: [
				{
					type: "openapi_toolset",
					name: "billing",
					document,
					default_config: { permission_policy: { type: "always_ask" } },
				},
				{
					type: "openapi_toolset",
					name: "reports",
					document,
					base_url: reportsBase,
					include: { operations: ["getReport"] },
				},
			],
		})
		expect(await apiJson(`/v1/agents/${agent.id}`)).toMatchObject({
			status: 200,
			body: {
				tools: [
					{ name: "billing", base_url: billingBase, operations: [{ name: "getInvoice" }] },
					{ name: "reports", base_url: reportsBase, operations: [{ name: "getReport" }] },
				],
			},
		})
		const limited = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Restricted billing workspace",
			config: limitedTo(["other.example.com"]),
		})
		const blocked = await apiJson("/v1/sessions", {
			method: "POST",
			body: { agent: agent.id, environment_id: limited.id },
		})
		expect(blocked).toMatchObject({ status: 400, body: { error: { code: "mcp_server_blocked" } } })
		const permitted = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Billing workspace",
			config: limitedTo(["billing.example.com"]),
		})
		fakeOpenAI.setHandler((req) => {
			switch (req.toolOutputs.length) {
				case 0:
					return { kind: "tool_call", name: "tool_search", arguments: { query: "getInvoice" } }
				case 1:
					return {
						kind: "tool_call",
						name: "mcp__billing__getInvoice",
						arguments: { path: { id: "" } },
					}
				default:
					return { kind: "reply", text: req.toolOutputs.at(-1) ?? "" }
			}
		})
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agent.id,
			environment_id: permitted.id,
		})
		const send = (event: unknown) =>
			apiJson(`/v1/sessions/${session.id}/events`, { method: "POST", body: { events: [event] } })
		expect((await send(userMessage("Read invoice inv_1."))).status).toBe(200)
		const events = () => listAllEvents(session.id)
		await expect
			.poll(async () => (await events()).at(-1)?.stop_reason?.type, { timeout: 30_000 })
			.toBe("requires_action")
		const requested = (await events()).find((event) => event.type === "agent.mcp_tool_use")
		expect(requested).toMatchObject({
			name: "getInvoice",
			mcp_server_name: "billing",
			input: { path: { id: "" } },
		})
		expect(
			(
				await send({
					type: "user.tool_confirmation",
					tool_use_id: requested?.tool_use_id,
					result: "allow",
				})
			).status,
		).toBe(200)
		await expect
			.poll(async () => (await events()).at(-1)?.stop_reason?.type, { timeout: 30_000 })
			.toBe("end_turn")
		const history = await events()
		expect(history.find((event) => event.type === "agent.mcp_tool_result")).toMatchObject({
			is_error: true,
		})
		expect(history.find((event) => event.type === "agent.message")?.content?.[0]?.text).toContain(
			'The path parameter "id" cannot be empty',
		)
	}, 80_000)

	it("pauses a turn on a call that asks and on a custom tool, and goes on once each is answered", async () => {
		const open = await startFakeMcpServer(null, { modern: true })
		try {
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Asking Agent",
				model: TEST_MODEL,
				mcp_servers: [{ type: "url", name: "open", url: open.url }],
				tools: [
					{
						type: "custom",
						name: "lookup_order",
						description: "Looks an order up",
						input_schema: {
							type: "object",
							properties: { order: { type: "integer" } },
							required: ["order"],
						},
					},
				],
			})
			fakeOpenAI.setHandler((req) => {
				switch (req.toolOutputs.length) {
					case 0:
						return { kind: "tool_call", name: "tool_search", arguments: { query: "echo" } }
					case 1:
						return { kind: "tool_call", name: "mcp__open__echo", arguments: { text: "approved" } }
					case 2:
						return { kind: "tool_call", name: "lookup_order", arguments: { order: "42" } }
					default:
						return { kind: "reply", text: "Done." }
				}
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const send = (event: unknown) =>
				apiJson(`/v1/sessions/${session.id}/events`, { method: "POST", body: { events: [event] } })
			expect(
				(await send({ type: "user.message", content: [{ type: "text", text: "Go." }] })).status,
			).toBe(200)
			const waitingOn = async (count: number) => {
				for (let attempt = 0; attempt < 600; attempt++) {
					const events = await listAllEvents(session.id)
					const pauses = events.filter(
						(e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action",
					)
					if (pauses.length >= count) {
						return { events, ids: pauses.at(-1)?.stop_reason?.event_ids ?? [] }
					}
					await sleep(100)
				}
				throw new Error(`the turn did not pause ${count} times`)
			}
			const first = await waitingOn(1)
			const asked = first.events.find((e) => e.type === "agent.mcp_tool_use")
			expect(asked).toMatchObject({
				name: "echo",
				evaluated_permission: "ask",
				input: { text: "approved" },
			})
			expect(first.ids).toEqual([asked?.tool_use_id])
			expect(open.calls).toEqual([])
			expect(
				(
					await send({
						type: "user.tool_confirmation",
						tool_use_id: asked?.tool_use_id,
						result: "allow",
					})
				).status,
			).toBe(200)
			const second = await waitingOn(2)
			const custom = second.events.find((e) => e.type === "agent.custom_tool_use")
			expect(custom).toMatchObject({ name: "lookup_order", input: { order: 42 } })
			expect(open.calls.map((call) => call.arguments)).toEqual([{ text: "approved" }])
			expect(
				(
					await send({
						type: "user.custom_tool_result",
						custom_tool_use_id: custom?.tool_use_id,
						content: [{ type: "text", text: "shipped" }],
					})
				).status,
			).toBe(200)
			let events = await listAllEvents(session.id)
			for (
				let attempt = 0;
				attempt < 600 && !events.some((e) => e.type === "agent.message");
				attempt++
			) {
				await sleep(100)
				events = await listAllEvents(session.id)
			}
			const last = events.filter((e) => e.type === "session.status_idle").at(-1)
			expect(last?.stop_reason?.type).toBe("end_turn")
			expect(events.find((e) => e.type === "agent.message")?.content?.[0]?.text).toBe("Done.")
			expect(events.filter((e) => e.type === "agent.mcp_tool_use")).toHaveLength(1)
		} finally {
			await open.close()
		}
	}, 120_000)

	it.each([false, true])(
		"resumes a remote MCP task in the same turn or cancels it on interrupt (%s)",
		async (interrupt) => {
			const asking = await startScriptedMcpServer({
				protocolVersion: "2026-07-28",
				tools: [
					{
						name: "book",
						description: "Books a seat.",
						inputSchema: { type: "object", properties: { flight: { type: "string" } } },
					},
				],
				taskDelayMs: interrupt ? 60_000 : 1800,
			})
			try {
				const environment = await createResource<{ readonly id: string }>("/v1/environments", {
					name: "Asking MCP",
					config: limitedTo([new URL(asking.url).host]),
				})
				const agent = await createResource<{ readonly id: string }>("/v1/agents", {
					name: "Booking Agent",
					model: TEST_MODEL,
					mcp_servers: [{ type: "url", name: "air", url: asking.url }],
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "air",
							default_config: { permission_policy: { type: "always_allow" } },
						},
					],
				})
				fakeOpenAI.setHandler((req) => {
					switch (req.toolOutputs.length) {
						case 0:
							return { kind: "tool_call", name: "tool_search", arguments: { query: "book" } }
						case 1:
							return { kind: "tool_call", name: "mcp__air__book", arguments: { flight: "CF1" } }
						default:
							return { kind: "reply", text: `Result: ${req.toolOutputs.at(-1) ?? ""}` }
					}
				})
				const session = await createResource<SessionResource>("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				const send = (event: unknown) =>
					apiJson(`/v1/sessions/${session.id}/events`, {
						method: "POST",
						body: { events: [event] },
					})
				expect(
					(await send({ type: "user.message", content: [{ type: "text", text: "Book it." }] }))
						.status,
				).toBe(200)

				await expect.poll(() => asking.methods, { timeout: 30_000 }).toContain("tasks/get")
				if (interrupt) {
					expect((await send({ type: "user.interrupt" })).status).toBe(200)
					await expect.poll(() => asking.methods, { timeout: 15_000 }).toContain("tasks/cancel")
				} else {
					await expect
						.poll(
							async () =>
								(await listAllEvents(session.id)).find((e) => e.type === "agent.message")
									?.content?.[0]?.text,
							{ timeout: 30_000 },
						)
						.toContain("finished remotely")
					expect(asking.methods.filter((m) => m === "tasks/get").length).toBeGreaterThan(1)
				}
				expect(asking.methods.filter((m) => m === "tools/call")).toHaveLength(1)
			} finally {
				await asking.close()
			}
		},
		90_000,
	)

	it("pauses a call whose server asks the person for a field, and finishes it with their answer", async () => {
		const asking = await startScriptedMcpServer({
			protocolVersion: "2026-07-28",
			tools: [
				{
					name: "book",
					description: "Books a seat.",
					inputSchema: { type: "object", properties: { flight: { type: "string" } } },
				},
			],
			elicit: {
				requests: {
					seat: {
						method: "elicitation/create",
						params: {
							mode: "form",
							message: "Which seat?",
							requestedSchema: {
								type: "object",
								properties: { seat: { type: "string" } },
								required: ["seat"],
							},
						},
					},
				},
				answer: (responses) => `booked:${JSON.stringify(responses)}`,
			},
		})
		try {
			const environment = await createResource<{ readonly id: string }>("/v1/environments", {
				name: "Asking MCP",
				config: limitedTo([new URL(asking.url).host]),
			})
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Booking Agent",
				model: TEST_MODEL,
				mcp_servers: [{ type: "url", name: "air", url: asking.url }],
				tools: [
					{
						type: "mcp_toolset",
						mcp_server_name: "air",
						default_config: { permission_policy: { type: "always_allow" } },
					},
				],
			})
			fakeOpenAI.setHandler((req) => {
				switch (req.toolOutputs.length) {
					case 0:
						return { kind: "tool_call", name: "tool_search", arguments: { query: "book" } }
					case 1:
						return { kind: "tool_call", name: "mcp__air__book", arguments: { flight: "CF1" } }
					default:
						return { kind: "reply", text: `Result: ${req.toolOutputs.at(-1) ?? ""}` }
				}
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			const send = (event: unknown) =>
				apiJson(`/v1/sessions/${session.id}/events`, { method: "POST", body: { events: [event] } })
			expect(
				(await send({ type: "user.message", content: [{ type: "text", text: "Book it." }] }))
					.status,
			).toBe(200)
			let events = await listAllEvents(session.id)
			for (
				let attempt = 0;
				attempt < 600 &&
				!events.some(
					(e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action",
				);
				attempt++
			) {
				await sleep(100)
				events = await listAllEvents(session.id)
			}
			const question = events.find((e) => e.type === "agent.custom_tool_use")
			expect(question).toMatchObject({
				name: "book",
				mcp_server_name: "air",
				input: {
					input_requests: {
						seat: { method: "elicitation/create", params: { message: "Which seat?" } },
					},
				},
			})
			expect(asking.calls).toHaveLength(1)
			expect(
				(
					await send({
						type: "user.custom_tool_result",
						custom_tool_use_id: question?.tool_use_id,
						content: [
							{
								type: "text",
								text: JSON.stringify({ action: "accept", content: { seat: "12A" } }),
							},
						],
					})
				).status,
			).toBe(200)
			for (
				let attempt = 0;
				attempt < 600 && !events.some((e) => e.type === "agent.message");
				attempt++
			) {
				await sleep(100)
				events = await listAllEvents(session.id)
			}
			expect(asking.calls.at(-1)).toMatchObject({
				name: "book",
				arguments: { flight: "CF1" },
				inputResponses: { seat: { action: "accept", content: { seat: "12A" } } },
				requestState: "asked-once",
			})
			expect(events.find((e) => e.type === "agent.message")?.content?.[0]?.text).toContain(
				"booked:",
			)
			expect(events.filter((e) => e.type === "session.status_idle").at(-1)?.stop_reason?.type).toBe(
				"end_turn",
			)
		} finally {
			await asking.close()
		}
	}, 120_000)

	it(
		"materializes skills, uploads, artifacts, and writable memory stores directly for bash and emits tool_kind",
		{ timeout: 240_000, tags: ["acceptance"] },
		async () => {
			const skillArtifact = await createResource<{ readonly id: string }>("/v1/artifacts", {
				name: "Bash skill",
				files: [
					{
						path: "SKILL.md",
						content:
							"---\nname: bash-skill\ndescription: Skill readable from bash.\n---\nSKILL-TOKEN-77\n",
					},
				],
			})
			const dataArtifact = await createResource<{ readonly id: string }>("/v1/artifacts", {
				name: "Bash Data",
				files: [{ path: "info.txt", content: "ARTIFACT-TOKEN-88\n" }],
			})
			const uploadRes = await uploadFile(
				"filename=input.txt",
				new TextEncoder().encode("UPLOAD-TOKEN-99\n"),
			)
			expect(uploadRes.status).toBe(201)
			const uploaded = (await uploadRes.json()) as { readonly id: string }
			const store = await createResource<{ readonly id: string }>("/v1/memory_stores", {
				name: "Bash Notes",
				description: "Writable memory verified from bash.",
			})
			const seeded = await apiJson(`/v1/memory_stores/${store.id}/memories`, {
				method: "POST",
				body: { path: "/seed.md", content: "MEMORY-SEED-11\n" },
			})
			expect(seeded.status).toBe(201)

			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
				resources: [
					{ type: "skill", artifact_id: skillArtifact.id },
					{ type: "artifact", artifact_id: dataArtifact.id },
					{ type: "file", file_id: uploaded.id },
					{ type: "memory_store", memory_store_id: store.id, access: "read_write" },
				],
			})
			const turnSteps: ReadonlyArray<FakeOpenAIAction> = [
				{
					kind: "tool_call",
					name: "bash",
					arguments: {
						command: [
							"cat /mnt/skills/bash-skill/SKILL.md",
							"cat /mnt/artifacts/bash-data/info.txt",
							"cat /mnt/session/uploads/input.txt",
							"cat /mnt/memory/bash-notes/seed.md",
							String.raw`printf 'MEMORY-FROM-BASH-22\n' > /mnt/memory/bash-notes/from-bash.md`,
						].join(" && "),
					},
				},
				{
					kind: "tool_call",
					name: "read",
					arguments: { path: "/mnt/memory/bash-notes/from-bash.md" },
				},
			]
			fakeOpenAI.setHandler(
				(req) =>
					turnSteps[req.toolOutputs.length] ?? {
						kind: "reply",
						text: `Mounted: ${req.toolOutputs.join(" | ")}`,
					},
			)
			const reply = await replyAfterTurn(session.id, "Inspect all mounts from bash.", 1)
			expect(reply).toContain("SKILL-TOKEN-77")
			expect(reply).toContain("ARTIFACT-TOKEN-88")
			expect(reply).toContain("UPLOAD-TOKEN-99")
			expect(reply).toContain("MEMORY-SEED-11")
			expect(reply).toContain("MEMORY-FROM-BASH-22")

			const toolUses = (await listAllEvents(session.id)).filter(
				(event) => event.type === "agent.tool_use",
			)
			expect(toolUses.map(({ name, tool_kind }) => ({ name, tool_kind }))).toEqual([
				{ name: "bash", tool_kind: "execute" },
				{ name: "read", tool_kind: "read" },
			])
			expect(await storedMemories(store.id)).toEqual({
				"/seed.md": "MEMORY-SEED-11\n",
				"/from-bash.md": "MEMORY-FROM-BASH-22\n",
			})

			const secondSession = await createResource<SessionResource>("/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
				resources: [{ type: "memory_store", memory_store_id: store.id, access: "read_only" }],
			})
			fakeOpenAI.setHandler((req) =>
				req.toolOutputs.length === 0
					? {
							kind: "tool_call",
							name: "bash",
							arguments: { command: "cat /mnt/memory/bash-notes/from-bash.md" },
						}
					: { kind: "reply", text: `Cross-session: ${req.toolOutputs[0] ?? ""}` },
			)
			const crossSessionReply = await replyAfterTurn(
				secondSession.id,
				"Read persisted memory from bash.",
				1,
			)
			expect(crossSessionReply).toContain("MEMORY-FROM-BASH-22")
		},
	)

	it(
		"keeps unsaved memory text aside when a new Agent version mounts the store read-only",
		{ timeout: 240_000, tags: ["acceptance"] },
		async () => {
			const store = await createResource<{ readonly id: string }>("/v1/memory_stores", {
				name: "Aside notes",
			})
			const seeded = await apiJson(`/v1/memory_stores/${store.id}/memories`, {
				method: "POST",
				body: { path: "/seed.md", content: "SEED-31\n" },
			})
			expect(seeded.status).toBe(201)
			const mounted = (access: "read_write" | "read_only") => ({
				memory_stores: [{ type: "memory_store", memory_store_id: store.id, access }],
			})
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Aside agent",
				model: TEST_MODEL,
				...mounted("read_write"),
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			// A byte that is not UTF-8 keeps both files from being saved.
			const commands = [
				String.raw`cd /mnt/memory/aside-notes && printf 'EDITED-32\377' > seed.md && printf 'NEW-33\377' > new.md`,
				"cat /mnt/memory/aside-notes/* && cat -v /mnt/unsaved-memory/aside-notes/*",
			]
			fakeOpenAI.setHandler(({ lastUserText, toolOutputs }) =>
				toolOutputs.length === 0
					? {
							kind: "tool_call",
							name: "bash",
							arguments: { command: commands[lastUserText === "Write." ? 0 : 1] ?? "" },
						}
					: { kind: "reply", text: toolOutputs.join("\n") },
			)
			expect(await replyAfterTurn(session.id, "Write.", 1)).toContain("Not saved to memory")
			for (const [path, body] of [
				[`/v1/agents/${agent.id}`, mounted("read_only")],
				[`/v1/sessions/${session.id}`, { agent_version: 2 }],
			] as const) {
				expect((await apiJson(path, { method: "POST", body })).status).toBe(200)
			}

			const reply = await replyAfterTurn(session.id, "Read.", 2)
			expect(reply).toContain("SEED-31\nNEW-33M-^?EDITED-32M-^?")
			expect(reply).toContain("The folder with them is now /mnt/unsaved-memory/aside-notes")
			expect(await storedMemories(store.id)).toEqual({ "/seed.md": "SEED-31\n" })
		},
	)
})
