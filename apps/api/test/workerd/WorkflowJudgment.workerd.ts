import type { AutomationRunResource } from "@checkfu/sdk/Api"
import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { boundNames, startAlchemyDev, TEST_CLOUDFLARE_AI_KEY, userMessage } from "./WorkerdStack.ts"
import {
	cloudflareGateway,
	fixtureStack,
	startJudgmentProvider,
	startJudgmentWorker,
} from "./WorkflowJudgmentFixture.ts"
import { TEST_MODEL } from "./TestModel.ts"

it.for([
	{
		label: "typesafe credential's Worker",
		credentialProvider: "typesafe",
		origin: "https://api.typesafe.ai",
		endpoint: "/v1/systemone",
		model: "jev",
		nestedModel: null,
	},
	{
		label: "openrouter credential's Worker",
		credentialProvider: "openrouter",
		origin: "https://openrouter.ai",
		endpoint: "/api/alpha/decisions",
		model: "fixture/decision-small:free",
		nestedModel: null,
	},
	{
		label: "Cloudflare gateway from the harness Worker",
		credentialProvider: null,
		origin: "https://api.cloudflare.com",
		endpoint: `/client/v4/accounts/${cloudflareGateway.account}/ai/run`,
		model: "cloudflare-ai-gateway/typesafe/jev-1.14.0",
		nestedModel: null,
	},
	{
		label: "Cloudflare Workers AI gateway from the harness Worker",
		credentialProvider: null,
		origin: "https://api.cloudflare.com",
		endpoint: `/client/v4/accounts/${cloudflareGateway.account}/ai/run`,
		model: "cloudflare-ai-gateway/@cf/cloudflare/clef-flash",
		nestedModel: "clef-flash",
	},
] as const)(
	"routes a saved workflow decision through the $label",
	{ tags: ["acceptance"], timeout: 120_000 },
	async ({ credentialProvider, origin, endpoint, model, nestedModel }, { signal }) => {
		const gateway = credentialProvider === null
		const answer = {
			answers: { answer: { type: "noul", noul: 0.96 } },
			usage: { input_tokens: 7 },
		}
		const provider = await startJudgmentProvider((body) => {
			if (nestedModel !== null) {
				const request = JSON.parse(body) as { input?: { model?: string } }
				return request.input?.model === nestedModel
					? { success: true, result: answer }
					: { success: false, errors: [{ message: "The model selector is required." }] }
			}
			return gateway
				? { success: true, result: { state: "The service is down.", result: answer } }
				: answer
		})
		// Saving a key also checks it against the provider's model list once (#2228); count decisions only.
		const decisionCalls = () =>
			provider.calls.filter((call) => call.endpoint === `${origin}${endpoint}`)
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startJudgmentWorker(
				provider.url,
				provider.url,
				signal,
				undefined,
				origin,
				gateway,
			)
			const { apiJson, apiFetch, createResource, pollResourceReady } = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const key = gateway ? TEST_CLOUDFLARE_AI_KEY : "stored-decision-fixture"
			let id = ""
			if (gateway) {
				expect(boundNames(worker.stage, "ApiWorker", fixtureStack)).not.toContain(
					"CLOUDFLARE_AI_API_KEY",
				)
				expect(boundNames(worker.stage, "PiHarnessWorker", fixtureStack)).toContain(
					"CLOUDFLARE_AI_API_KEY",
				)
			} else {
				const stored = await apiFetch("/v1/provider_credentials", {
					method: "POST",
					body: { provider: credentialProvider, display_name: "Workflow fixture", key },
				})
				expect(stored.status).toBe(201)
				const text = await stored.text()
				expect(text).not.toContain(key)
				id = (JSON.parse(text) as { readonly id: string }).id
			}

			const agent = await createResource("/v1/agents", { name: "Review", model: TEST_MODEL })
			const environment = await createResource("/v1/environments", { name: "Review" })
			const created = await apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": "workflow-judgment-custody" },
				body: {
					name: "Triage a sample",
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [userMessage("Review.")],
					start: "triage",
					nodes: {
						triage: {
							type: "decide",
							model,
							...(gateway ? {} : { provider_credential_id: id }),
							input: "{{trigger.body.summary}}",
							question: { type: "yes_no", ask: "Is this an incident?" },
							then: { yes: "page", no: null, unsure: null, error: "triage" },
							repeat: { exit: "error", max_attempts: 2, exhausted: "unavailable" },
						},
						page: { type: "end", result: "Page the team" },
						unavailable: { type: "end", result: "Decision unavailable" },
					},
				},
			})
			expect([201, 202], JSON.stringify(created.body)).toContain(created.status)
			const automation = await pollResourceReady<{ readonly id: string }>(
				`/v1/automations/${created.body.id}`,
			)
			const run = async () => {
				const queued = await apiJson<{ readonly id: string }>(
					`/v1/automations/${automation.id}/run_with_input`,
					{
						method: "POST",
						body: { input: { summary: "The service is down.", private: "Never send" } },
					},
				)
				expect(queued.status).toBe(201)
				const read = () =>
					apiJson<typeof AutomationRunResource.Encoded>(`/v1/automation_runs/${queued.body.id}`)
				await expect.poll(read, { timeout: 30_000 }).toMatchObject({
					status: 200,
					body: { status: "succeeded" },
				})
				return (await read()).body
			}
			const accepted = await run()
			expect(decisionCalls()).toHaveLength(1)
			expect(accepted).toMatchObject({
				session_id: null,
				result: "Page the team",
				steps: [{ node: "triage", exit: "yes", probability: 0.96 }, { node: "page" }],
			})
			expect(decisionCalls()[0]).toMatchObject({
				endpoint: `${origin}${endpoint}`,
				authorization: `Bearer ${key}`,
			})
			expect(decisionCalls()[0]?.body).not.toContain("Never send")
			expect(JSON.stringify(accepted)).not.toContain(key)
			const body: unknown = JSON.parse(decisionCalls()[0]?.body ?? "")
			if (gateway) {
				expect(decisionCalls()[0]?.gateway).toBe(cloudflareGateway.gateway)
				expect(body).toEqual({
					model: model.slice("cloudflare-ai-gateway/".length),
					input: {
						...(nestedModel === null ? {} : { model: nestedModel }),
						state: "The service is down.",
						questions: { answer: { type: "noul", instructions: "Is this an incident?" } },
					},
				})
				return
			}
			expect(body).toMatchObject({ model, state: "The service is down." })

			expect((await apiFetch(`/v1/provider_credentials/${id}`, { method: "DELETE" })).status).toBe(
				200,
			)
			const refused = await run()
			expect(refused).toMatchObject({
				session_id: null,
				result: "Decision unavailable",
				steps: [
					{
						node: "triage",
						exit: "error",
						error: { type: "judgment_credential_rejected" },
						repeat: { attempt: 1, exhausted: false },
					},
					{
						node: "triage",
						visit: 2,
						exit: "error",
						error: { type: "judgment_credential_rejected" },
						repeat: { attempt: 2, exhausted: true },
					},
					{ node: "unavailable" },
				],
			})
			expect(decisionCalls()).toHaveLength(1)
		} finally {
			await worker?.stop()
			await provider.close()
		}
	},
)

it(
	"recovers a workflow between an agent revision and the next visit to that agent",
	{ tags: ["acceptance"], timeout: 360_000 },
	async ({ signal }) => {
		const judged: Array<string> = []
		const provider = await startJudgmentProvider((body) => {
			const { state } = JSON.parse(body) as { readonly state: string }
			judged.push(state)
			return {
				answers: { ready: { type: "noul", noul: state === "First draft" ? 0.05 : 0.97 } },
				usage: { input_tokens: 7 },
			}
		})
		let initialPrompts = 0
		const model = await startFakeOpenAIResponsesServer(({ lastUserText }) => {
			if (lastUserText.startsWith("Revise your previous reply")) {
				return { kind: "reply", text: "First visit revised" }
			}
			initialPrompts += 1
			return { kind: "reply", text: initialPrompts === 1 ? "First draft" : "Second visit reply" }
		})
		let worker: Awaited<ReturnType<typeof startJudgmentWorker>> | undefined
		const stages = new Set<string>()
		try {
			worker = await startJudgmentWorker(provider.url, model.baseUrl, signal)
			stages.add(worker.stage)
			const { apiJson, createResource, pollResourceReady } = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const stored = await apiJson<{ readonly id: string }>("/v1/provider_credentials", {
				method: "POST",
				body: { provider: "typesafe", display_name: "Workflow fixture", key: "criteria-fixture" },
			})
			expect(stored.status).toBe(201)
			const credential = stored.body.id
			const [agent, environment] = await Promise.all([
				createResource("/v1/agents", { name: "Review a draft", model: TEST_MODEL }),
				createResource("/v1/environments", { name: "Draft review" }),
			])
			const graph = {
				start: "draft",
				nodes: {
					draft: {
						type: "agent",
						criteria: {
							provider_credential_id: credential,
							checks: [{ name: "ready", ask: "Is the draft ready?" }],
							max_attempts: 2,
						},
						then: { done: "checkpoint", error: null, needs_action: null, not_met: null },
					},
					checkpoint: {
						type: "approve",
						message: "Continue the review?",
						then: { approved: "check", declined: null, timed_out: null },
					},
					check: {
						type: "if",
						cases: [
							{
								when: {
									all: [
										{
											value: "{{nodes.draft.output.text}}",
											op: "equals",
											to: "First visit revised",
										},
									],
								},
								then: "draft",
							},
						],
						else: "finish",
						repeat: { exit: "case_1", max_attempts: 2, exhausted: "finish" },
					},
					finish: { type: "end", result: "{{nodes.draft.output.text}}" },
				},
			} satisfies AutomationGraph
			const created = await apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": "workflow-agent-repeat-restart" },
				body: {
					...graph,
					name: "Repeat a reviewed agent",
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [userMessage("Write a draft.")],
				},
			})
			expect([201, 202], JSON.stringify(created.body)).toContain(created.status)
			const automation = await pollResourceReady<{ readonly id: string }>(
				`/v1/automations/${created.body.id}`,
				undefined,
				15_000,
				signal,
			)
			const queued = await apiJson<{ readonly id: string }>(
				`/v1/automations/${automation.id}/run`,
				{
					method: "POST",
					signal,
				},
			)
			expect(queued.status).toBe(201)
			type Run = typeof AutomationRunResource.Encoded
			const path = `/v1/automation_runs/${queued.body.id}`
			const waiting = (visit: number) =>
				pollResourceReady<Run>(
					path,
					(run) => run.status === "waiting" && (run.wait?.visit ?? 1) === visit,
					40_000,
					signal,
				)
			const approve = (visit: number) =>
				apiJson(`${path}/approval`, {
					method: "POST",
					body: { node: "checkpoint", resolution: "approved", visit },
					signal,
				})
			const first = await waiting(1)
			const firstStep = {
				node: "draft",
				exit: "done",
				output: { text: "First visit revised" },
				agent: { id: agent.id, version: 1 },
				criteria: [{ attempt: 1 }, { attempt: 2 }],
			}
			const checkpoint = { node: "checkpoint", exit: null }
			expect(first.steps).toMatchObject([firstStep, checkpoint])
			expect(judged).toEqual(["First draft", "First visit revised"])
			const stage = worker.stage
			await worker.crash()
			worker = await startJudgmentWorker(provider.url, model.baseUrl, signal, stage)
			expect((await waiting(1)).steps).toMatchObject([firstStep, checkpoint])
			expect((await approve(1)).status).toBe(200)
			const second = await waiting(2)
			const secondDraft = second.steps?.at(-2)
			expect(secondDraft).toMatchObject({
				node: "draft",
				visit: 2,
				exit: "done",
				output: { text: "Second visit reply" },
				agent: { id: agent.id, version: 1 },
				criteria: [{ attempt: 1 }],
			})
			expect(secondDraft?.session_id).toEqual(expect.any(String))
			expect(secondDraft?.session_id).not.toBe(first.steps?.[0]?.session_id)
			expect(judged).toEqual(["First draft", "First visit revised", "Second visit reply"])
			expect((await approve(2)).status).toBe(200)
			const finished = await pollResourceReady<Run>(
				path,
				(run) => run.status === "succeeded",
				30_000,
				signal,
			)
			expect(finished.result).toBe("Second visit reply")
			expect(finished.steps?.slice(-2)).toMatchObject([
				{ node: "check", visit: 2, exit: "else" },
				{ node: "finish" },
			])
		} finally {
			try {
				await worker?.stop()
			} finally {
				await Promise.all([provider.close(), model.close(), removeCrashedRuntimes(stages)])
			}
		}
	},
)

it(
	"judges the Artifact version written for each attempt and records the revision prompt",
	{ tags: ["acceptance"], timeout: 480_000 },
	async ({ signal }) => {
		const judged: Array<string> = []
		const provider = await startJudgmentProvider((body) => {
			const { state } = JSON.parse(body) as { readonly state: string }
			judged.push(state)
			return {
				answers: { ready: { type: "noul", noul: state === "Approved report" ? 0.98 : 0.04 } },
				usage: { input_tokens: 7 },
			}
		})
		const revisionPrompt = "Update draft.md in the report Artifact."
		const write = Promise.withResolvers<void>()
		const model = await startFakeOpenAIResponsesServer(async ({ lastUserText }) => {
			if (lastUserText.startsWith(revisionPrompt)) {
				await write.promise
				return { kind: "reply", text: "The Artifact was updated." }
			}
			return { kind: "reply", text: "The draft is ready for review." }
		})
		let worker: Awaited<ReturnType<typeof startJudgmentWorker>> | undefined
		try {
			worker = await startAlchemyDev(model.baseUrl, provider.url, undefined, {
				signal,
				oauthProviderUrl: provider.url,
				oauthProviderOrigin: "https://api.typesafe.ai",
				waitForApply: true,
				fixture: {
					config: "apps/api/test/workerd/WorkflowModelFixture.stack.ts",
					stack: "WorkflowModelFixture",
					worker: "ApiWorker",
				},
			})
			const { apiJson, createResource, pollResourceReady } = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const [artifact, agent, environment, providerCredential] = await Promise.all([
				createResource("/v1/artifacts", {
					name: "Report",
					files: [{ path: "draft.md", content: "Incomplete report" }],
				}),
				createResource("/v1/agents", { name: "Report writer", model: TEST_MODEL }),
				createResource("/v1/environments", { name: "Reports" }),
				createResource("/v1/provider_credentials", {
					provider: "typesafe",
					display_name: "Artifact review",
					key: "artifact-judgment-fixture",
				}),
			])
			const definition = (artifactId: string) => ({
				name: "Review the report Artifact",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [userMessage("Prepare the report Artifact.")],
				start: "draft",
				nodes: {
					draft: {
						type: "agent",
						criteria: {
							provider_credential_id: providerCredential.id,
							checks: [{ name: "ready", ask: "Does the report meet the rubric?" }],
							source: {
								type: "artifact",
								artifact_id: artifactId,
								path: "draft.md",
								revision_prompt: revisionPrompt,
							},
							max_attempts: 2,
						},
						then: { done: "end", needs_action: null, not_met: null, error: null },
					},
					end: { type: "end", result: "{{nodes.draft.output.text}}" },
				},
			})
			const automation = await createResource("/v1/automations", definition(artifact.id))
			const queued = await apiJson<{ readonly id: string }>(
				`/v1/automations/${automation.id}/run`,
				{
					method: "POST",
					signal,
				},
			)
			expect(queued.status).toBe(201)
			const runPath = `/v1/automation_runs/${queued.body.id}`
			const revision = await model
				.waitForRequest(({ lastUserText }) => lastUserText.startsWith(revisionPrompt), 40_000)
				.catch(async (error: unknown) => {
					const run = await apiJson(runPath, { signal })
					throw new Error(
						`The Agent revision was not requested. ${JSON.stringify({ run: run.body, prompts: model.requests.map(({ lastUserText }) => lastUserText), judged })}`,
						{ cause: error },
					)
				})
			expect(revision.lastUserText).toContain("Does the report meet the rubric?")
			expect(judged).toEqual(["Incomplete report"])
			const revised = await apiJson(`/v1/artifacts/${artifact.id}/versions`, {
				method: "POST",
				body: { version: 1, files: [{ path: "draft.md", content: "Approved report" }] },
				signal,
			})
			expect(revised.status).toBe(201)
			write.resolve()
			const run = await pollResourceReady<typeof AutomationRunResource.Encoded>(
				runPath,
				({ status }) => status === "succeeded",
				35_000,
				signal,
			)
			expect(judged).toEqual(["Incomplete report", "Approved report"])
			expect(run).toMatchObject({
				result: "The Artifact was updated.",
				steps: [
					{
						node: "draft",
						exit: "done",
						criteria: [
							{ attempt: 1, artifact: { artifact_id: artifact.id, path: "draft.md", version: 1 } },
							{ attempt: 2, artifact: { artifact_id: artifact.id, path: "draft.md", version: 2 } },
						],
					},
					{ node: "end" },
				],
			})
			const owner = await createResource("/v1/workspaces", { name: "Separate reports" })
			const foreign = await apiJson<{ readonly id: string }>("/v1/artifacts", {
				method: "POST",
				headers: { [WORKSPACE_HEADER]: owner.id },
				body: {
					name: "Separate report",
					files: [{ path: "draft.md", content: "Another team's report" }],
				},
				signal,
			})
			expect(foreign.status).toBe(201)
			expect(
				await apiJson("/v1/automations", {
					method: "POST",
					body: definition(foreign.body.id),
					signal,
				}),
			).toMatchObject({
				status: 400,
				body: { error: { message: "draft: choose an available resource in this workspace." } },
			})
			const withReference = await createResource(
				"/v1/automations",
				definition("{{trigger.body.artifact_id}}"),
			)
			const denied = await apiJson<{ readonly id: string }>(
				`/v1/automations/${withReference.id}/run_with_input`,
				{
					method: "POST",
					body: { input: { artifact_id: foreign.body.id } },
					signal,
				},
			)
			expect(denied.status).toBe(201)
			const unavailable = await pollResourceReady<typeof AutomationRunResource.Encoded>(
				`/v1/automation_runs/${denied.body.id}`,
				({ status }) => status === "failed",
				35_000,
				signal,
			)
			expect(unavailable.steps).toMatchObject([
				{
					node: "draft",
					exit: "error",
					error: { type: "workflow_resource_unavailable" },
				},
			])
			expect(judged).toEqual(["Incomplete report", "Approved report"])
		} finally {
			write.resolve()
			await worker?.stop()
			await model.close()
			await provider.close()
		}
	},
)

it(
	"keeps the entire message for consolidation after a notes edit and a Worker restart",
	{ tags: ["acceptance"], timeout: 120_000 },
	async ({ signal }) => {
		const text = "first fact " + "🚀".repeat(4000) + " last fact"
		let price: number | undefined = 0.001
		let replacement = "Both facts"
		const prompts: Array<string> = []
		const provider = await startJudgmentProvider((body) => {
			if (body === "") {
				return { data: [] }
			}
			const request = JSON.parse(body) as { messages?: Array<{ content: string }> }
			const prompt = request.messages?.[0]?.content
			if (prompt !== undefined) {
				prompts.push(prompt)
			}
			return {
				choices: [{ finish_reason: "stop", message: { content: replacement } }],
				usage: {
					prompt_tokens: 101,
					completion_tokens: 12,
					...(price === undefined ? {} : { cost: price }),
					is_byok: false,
				},
			}
		})
		const model = await startFakeOpenAIResponsesServer(({ lastUserText }) => ({
			kind: "reply",
			text: lastUserText.startsWith("Start of a partial read")
				? "End of a partial read " + "y".repeat(8000)
				: "Noted.",
		}))
		let worker: Awaited<ReturnType<typeof startJudgmentWorker>> | undefined
		const stages = new Set<string>()
		const start = (stage?: string) =>
			startJudgmentWorker(provider.url, model.baseUrl, signal, stage, "https://openrouter.ai")
		try {
			worker = await start()
			stages.add(worker.stage)
			const { apiJson, createResource, pollResourceReady, waitForSession } = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const credential = await createResource("/v1/provider_credentials", {
				provider: "openrouter",
				display_name: "Fold",
				key: "sk-or-fixture",
			})
			const agent = await createResource("/v1/agents", { name: "Review", model: TEST_MODEL })
			const environment = await createResource("/v1/environments", { name: "Review" })
			const publish = async (...messages: ReadonlyArray<string>) => {
				const newSessions: Array<string> = []
				for (const message of messages) {
					const current = await createResource("/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [userMessage(message)],
					})
					await waitForSession(
						current.id,
						(s) => s.status === "idle" && s.turn === 1,
						30_000,
						signal,
					)
					newSessions.push(current.id)
				}
				// The workspace listing receives idle status asynchronously.
				await expect
					.poll(
						async () => {
							const listed = await apiJson<{
								readonly data: ReadonlyArray<{ readonly id: string }>
							}>("/v1/sessions?statuses[]=idle", { signal })
							expect(listed.status).toBe(200)
							return listed.body.data.map((row) => row.id)
						},
						{ timeout: 20_000 },
					)
					.toEqual(expect.arrayContaining(newSessions))
			}
			await publish(text)
			const store = await createResource("/v1/memory_stores", { name: "Team notes" })
			const memories = `/v1/memory_stores/${store.id}/memories`
			const notes = await createResource(memories, {
				path: "/notes.md",
				content: "a".repeat(52_000),
			})
			const automation = await createResource("/v1/automations", {
				name: "Fold Session",
				start: "fold",
				nodes: {
					fold: {
						type: "consolidate",
						agent_id: agent.id,
						memory_store_id: store.id,
						path: "/notes.md",
						model: "lab/small",
						provider_credential_id: credential.id,
						max_cost_micro_usd: 1000,
						then: { out: "done", none: "idle", conflict: null, error: null },
					},
					done: { type: "end", result: "folded" },
					idle: { type: "end", result: "idle" },
				},
			})
			const run = async () => {
				const queued = await apiJson<{ id: string }>(`/v1/automations/${automation.id}/run`, {
					method: "POST",
					signal,
				})
				expect(queued.status, JSON.stringify(queued.body)).toBe(201)
				return pollResourceReady<typeof AutomationRunResource.Encoded>(
					`/v1/automation_runs/${queued.body.id}`,
					(r) => r.status === "failed" || r.status === "succeeded",
					30_000,
					signal,
				)
			}
			expect((await run()).steps?.[0]).toMatchObject({
				exit: "error",
				error: { type: "workflow_consolidation_message_too_large" },
			})
			expect(prompts).toHaveLength(0)
			const entry = `${memories}/${notes.id}`
			expect(
				(await apiJson(entry, { method: "POST", body: { content: "# Notes" }, signal })).status,
			).toBe(200)
			const stage = worker.stage
			await worker.crash()
			worker = await start(stage)
			expect(await run()).toMatchObject({
				result: "folded",
				steps: [
					{
						node: "fold",
						input_tokens: 101,
						output_tokens: 12,
						output: { chunks: 1, sessions: 1, cost_micro_usd: 1000, stopped: "budget" },
					},
					{ node: "done" },
				],
			})
			expect(prompts[0]).toContain(text)
			expect((await run()).result).toBe("idle")
			expect(prompts).toHaveLength(1)
			price = undefined
			await publish("One more completed Session")
			const unpriced = await run()
			expect(unpriced.status).toBe("failed")
			expect(unpriced.steps?.[0]).toMatchObject({
				exit: "error",
				error: { type: "budget_unavailable" },
			})
			expect(prompts[1]).toContain("One more completed Session")
			expect((await run()).result).toBe("idle")
			expect(prompts).toHaveLength(2)
			// Only the first message of the second Session fits alongside the notes.
			price = 0
			await publish("Earlier Session is ready", "Start of a partial read " + "x".repeat(8000))
			expect(
				(await apiJson(entry, { method: "POST", body: { content: "a".repeat(52_000) }, signal }))
					.status,
			).toBe(200)
			const partial = await run()
			expect(partial.steps?.[0]).toMatchObject({
				exit: "out",
				output: { sessions: 2, chunks: 2, stopped: "caught_up" },
			})
			expect(prompts[2]).toContain("Earlier Session is ready")
			expect(prompts[2]).toContain("Start of a partial read")
			expect(prompts[2]).not.toContain("End of a partial read")
			expect(prompts[3]).toContain("End of a partial read")
			expect(prompts[3]).not.toContain("Start of a partial read")
			expect((await run()).result).toBe("idle")
			expect(prompts).toHaveLength(4)
			const current = await apiJson<{ version: number }>(entry, { signal })
			expect(current.status).toBe(200)
			expect((await apiJson(entry, { method: "DELETE", signal })).status).toBe(200)
			expect((await apiJson(entry, { signal })).status).toBe(404)
			await publish("Recreate notes after deletion")
			expect((await run()).result).toBe("folded")
			expect(prompts[4]).toContain("Recreate notes after deletion")
			expect(prompts[4]).not.toContain("Both facts")
			expect((await apiJson(entry, { signal })).body).toMatchObject({
				version: current.body.version + 2,
				content: "Both facts",
			})
			price = 0.001
			await publish("Keep the complete tail")
			replacement = "a".repeat(99_998) + "🚀"
			expect((await run()).steps?.[0]).toMatchObject({
				exit: "error",
				error: { type: "workflow_consolidation_result_too_large" },
			})
			expect((await apiJson(entry, { signal })).body).toMatchObject({
				version: current.body.version + 2,
				content: "Both facts",
			})
			replacement = "a".repeat(99_996) + "🚀"
			expect((await run()).result).toBe("folded")
			expect(prompts[5]).toContain("Keep the complete tail")
			expect(prompts[6]).toBe(prompts[5])
			expect((await apiJson(entry, { signal })).body).toMatchObject({
				version: current.body.version + 3,
				content: replacement,
			})
		} finally {
			try {
				await worker?.stop()
			} finally {
				await Promise.all([provider.close(), model.close(), removeCrashedRuntimes(stages)])
			}
		}
	},
)
