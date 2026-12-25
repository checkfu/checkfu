import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { storedDatabases } from "./StoredDatabases.ts"
import type { SessionEventItem } from "./WorkerdStack.ts"
import { REPO_ROOT, stageAlchemyDirectory, startAlchemyDev, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

// Set by tools/release/RecordStorage.ts: the fixture path this release's storage is written to.
// StorageRoundTrip.test.ts opens the recorded credentials with the same key.
const vaultEncryptionKeys = "recorded-storage-key"
const output = process.env["CHECKFU_RECORD_STORAGE"]

const catalogCall = {
	id: "catalog-request",
	name: "read_catalog",
	arguments: { title: "River Maps" },
}
const noteCall = { id: "save-note", name: "save_note", arguments: { text: "River Maps, shelf 7" } }
const prompt = "Arrange the reading list."
const catalogResult = "River Maps is on shelf 7."
const objectSchema = { type: "object", properties: { title: { type: "string" } } }

it.runIf(output !== undefined)(
	"records the storage this release writes for every released aggregate",
	{ timeout: 900_000 },
	async ({ signal }) => {
		if (output === undefined) {
			return
		}
		const openAI = await startFakeOpenAIResponsesServer((request) => {
			if (request.lastUserText !== prompt) {
				return { kind: "reply", text: "Unused turn." }
			}
			const call = request.toolOutputs.length === 0 ? catalogCall : noteCall
			return { kind: "tool_call", callId: call.id, name: call.name, arguments: call.arguments }
		})
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			const unused = "http://127.0.0.1:1"
			worker = await startAlchemyDev(openAI.baseUrl, unused, undefined, {
				oauthProviderUrl: unused,
				vaultEncryptionKeys,
				// Nothing listens there, so each delivery stays queued for another attempt.
				webhookEgressUrl: unused,
				signal,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const { baseUrl, stage } = worker
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const metadata = { team: "library" }
			const agent = await api.createResource("/v1/agents", {
				name: "Reading list",
				description: "Arrange the reading list.",
				model: TEST_MODEL,
				metadata,
				tools: [
					{
						type: "custom",
						name: catalogCall.name,
						description: "Find a title in the library catalog.",
						input_schema: objectSchema,
					},
					{
						type: "custom",
						name: noteCall.name,
						description: "Save a reading note.",
						input_schema: { type: "object", properties: { text: { type: "string" } } },
					},
				],
			})
			const environment = await api.createResource("/v1/environments", {
				name: "Library",
				metadata,
			})
			const uploaded = await api.uploadFile(
				"filename=reading-list.txt",
				new TextEncoder().encode("Field Notes\n"),
			)
			const uploadedRaw = await uploaded.text()
			expect(uploaded.status, uploadedRaw).toBe(201)
			const file = JSON.parse(uploadedRaw) as { readonly id: string }
			const vault = await api.createResource("/v1/vaults", {
				display_name: "Library vault",
				metadata,
			})
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				metadata,
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: ["https://tools.example.test/mcp"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: "reading-list-token",
				},
			})
			const webhook = await api.apiJson<{ readonly id: string }>("/v1/webhooks", {
				method: "POST",
				body: {
					url: "https://hooks.example.test/reading-list",
					description: "Reading list updates",
					event_types: ["session.status_idled"],
				},
			})
			expect(webhook.status, JSON.stringify(webhook.body)).toBe(201)
			const automation = await api.apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				body: {
					name: "Morning reading list",
					agent: { type: "agent", id: agent.id, version: 1 },
					environment_id: environment.id,
					initial_events: [userMessage(prompt)],
					resources: [{ type: "file", file_id: file.id }],
					vault_ids: [vault.id],
					metadata,
				},
			})
			expect([201, 202], JSON.stringify(automation.body)).toContain(automation.status)
			const providerCredential = await api.createResource("/v1/provider_credentials", {
				provider: "openai",
				display_name: "Library models",
				metadata,
				key: "reading-list-provider-key",
			})
			const oauthClient = await api.createResource("/v1/oauth_clients", {
				service: "github",
				client_id: "reading-list-app",
				client_secret: "reading-list-app-secret",
				metadata,
			})
			const review = { type: "approve", message: "Lend the book?" }
			const workflow = await api.createResource("/v1/automations", {
				name: "Lend a book",
				start: "checks",
				nodes: {
					checks: {
						type: "parallel",
						branches: {
							shelf: { type: "inline", start: "shelf" },
							desk: { type: "inline", start: "desk" },
						},
						then: { out: "review", error: null },
					},
					shelf: { type: "end", result: "shelf {{trigger.body.shelf}}" },
					desk: { type: "end", result: "desk" },
					review: { ...review, then: { approved: "lent", declined: null, timed_out: null } },
					lent: { type: "end", result: "{{nodes.checks.output.shelf.result}}" },
				},
			})
			const runToReview = async (shelf: number) => {
				const run = await api.createResource(`/v1/automations/${workflow.id}/run_with_input`, {
					input: { shelf },
				})
				const path = `/v1/automation_runs/${run.id}`
				await expect
					.poll(() => api.apiJson(path), { timeout: 60_000 })
					.toMatchObject({ body: { status: "waiting", wait: { node: "review" } } })
				return { id: run.id, path }
			}
			const finishedRun = await runToReview(7)
			const approved = await api.apiJson(`${finishedRun.path}/approval`, {
				method: "POST",
				body: { node: "review", resolution: "approved" },
			})
			expect(approved.status, JSON.stringify(approved.body)).toBe(200)
			await expect
				.poll(() => api.apiJson(finishedRun.path), { timeout: 60_000 })
				.toMatchObject({ body: { status: "succeeded", result: "shelf 7" } })
			const waitingRun = await runToReview(8)
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
				title: "Reading list draft",
				resources: [{ type: "file", file_id: file.id }],
				metadata,
			})

			const events = () => api.listAllEvents(session.id)
			const toolUse = async (name: string) =>
				(await events()).find(
					(event): event is SessionEventItem & { readonly tool_use_id: string } =>
						event.type === "agent.custom_tool_use" &&
						event.name === name &&
						event.tool_use_id !== undefined,
				)
			const sent = await api.apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(prompt)] },
			})
			expect(sent.status, JSON.stringify(sent.body)).toBe(200)
			const waitingForAction = async () =>
				(await events()).filter(
					(event) =>
						event.type === "session.status_idle" && event.stop_reason?.type === "requires_action",
				).length
			await expect.poll(() => toolUse(catalogCall.name), { timeout: 60_000 }).toBeDefined()
			// A result sent before the turn has paused continues it without a pause, so the first
			// requires_action idle is waited for: only then does the run stop twice.
			await expect.poll(waitingForAction, { timeout: 60_000 }).toBe(1)
			const catalog = await toolUse(catalogCall.name)
			const answered = await api.apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: {
					events: [
						{
							type: "user.custom_tool_result",
							custom_tool_use_id: catalog?.tool_use_id,
							content: [{ type: "text", text: catalogResult }],
						},
					],
				},
			})
			expect(answered.status, JSON.stringify(answered.body)).toBe(200)
			await expect.poll(() => toolUse(noteCall.name), { timeout: 60_000 }).toBeDefined()
			await expect.poll(waitingForAction, { timeout: 60_000 }).toBe(2)

			// Read the files only after workerd, their only writer, has stopped.
			await worker.halt()
			const databases = storedDatabases(join(stageAlchemyDirectory(stage), "local"))
			// Every Durable Object that holds the resources this run made is recorded with them: a
			// resource that left no row in any database is a recording that would replay nothing.
			const everything = JSON.stringify(databases)
			const made = {
				agent: agent.id,
				environment: environment.id,
				file: file.id,
				vault: vault.id,
				credential: credential.id,
				webhook: webhook.body.id,
				automation: automation.body.id,
				provider_credential: providerCredential.id,
				oauth_client: oauthClient.id,
				finished_run: finishedRun.id,
				waiting_run: waitingRun.id,
				session: session.id,
			}
			const unrecorded = Object.entries(made).filter(([, id]) => !everything.includes(id))
			expect(unrecorded).toEqual([])
			const toolConfirmations = databases.flatMap(
				({ tables }) => tables["tool_confirmations"]?.rows ?? [],
			)
			expect(
				toolConfirmations.map((row) => String(row["status"])).sort((a, b) => a.localeCompare(b)),
				"the answered call is returned and the other waits",
			).toEqual(["pending", "returned"])
			const recorded = {
				revision: execFileSync("git", ["rev-parse", "HEAD"], {
					cwd: REPO_ROOT,
					encoding: "utf8",
				}).trim(),
				made,
				databases,
			}
			mkdirSync(dirname(output), { recursive: true })
			writeFileSync(output, `${JSON.stringify(recorded, null, "\t")}\n`)
		} finally {
			try {
				await worker?.stop()
			} finally {
				await openAI.close()
			}
		}
	},
)
