import { execFileSync } from "node:child_process"
import { readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { deserialize } from "node:v8"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import type { SessionEventItem } from "./WorkerdStack.ts"
import { REPO_ROOT, stageAlchemyDirectory, startAlchemyDev, userMessage } from "./WorkerdStack.ts"

// Set by tools/release/RecordStorage.ts: the fixture path this release's storage is written to.
const output = process.env["CHECKFU_RECORD_STORAGE"]

interface StoredEvent {
	readonly event: unknown
	readonly envelope: { readonly stream: string }
}

interface StoredObject {
	readonly stream: string
	readonly events: ReadonlyArray<StoredEvent>
	readonly snapshot: unknown
}

// Every aggregate instance is one Durable Object, whose SQLite file keeps the stored events under
// `event:<seq>` and the stored state under `meta`. Read them as the release's code wrote them.
const storedAggregates = (stage: string): ReadonlyArray<StoredObject> => {
	const local = join(stageAlchemyDirectory(stage), "local")
	return readdirSync(local, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap(({ name }) =>
			readdirSync(join(local, name))
				.filter((file) => /^[0-9a-f]{64}\.sqlite$/u.test(file))
				.map((file) => join(local, name, file)),
		)
		.flatMap((path) => {
			using storage = new DatabaseSync(path, { readOnly: true })
			const kv = storage
				.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_cf_KV'")
				.get()
			if (kv === undefined) {
				return []
			}
			const rows = storage
				.prepare(
					"SELECT CAST(key AS TEXT) AS key, value FROM _cf_KV WHERE CAST(key AS TEXT) = 'meta' OR CAST(key AS TEXT) LIKE 'event:%' ORDER BY key",
				)
				.all()
				.map(({ key, value }) => ({
					key: String(key),
					value: deserialize(value as Uint8Array) as unknown,
				}))
			const events = rows.filter(({ key }) => key.startsWith("event:")).map(({ value }) => value)
			const meta = rows.find(({ key }) => key === "meta")?.value as
				| { readonly state: unknown }
				| undefined
			const first = events[0] as StoredEvent | undefined
			return first === undefined || meta === undefined
				? []
				: [
						{
							stream: first.envelope.stream,
							events: events as Array<StoredEvent>,
							snapshot: meta.state,
						},
					]
		})
}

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
				harness: "pi",
				model: "gpt-4o-mini",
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
			await expect.poll(() => toolUse(catalogCall.name), { timeout: 60_000 }).toBeDefined()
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
			await expect
				.poll(
					async () =>
						(await events()).filter(
							(event) =>
								event.type === "session.status_idle" &&
								event.stop_reason?.type === "requires_action",
						).length,
					{ timeout: 60_000 },
				)
				.toBe(2)

			// Read the files only after workerd, their only writer, has stopped.
			await worker.halt()
			const stored = storedAggregates(stage)
			const find = (aggregate: string, id: string) => {
				const found = stored.find(({ stream }) => stream === `${aggregate}/${id}`)
				if (found === undefined) {
					throw new Error(
						`No stored ${aggregate}/${id} among ${stored.map(({ stream }) => stream).join(", ")}`,
					)
				}
				return found
			}
			const created = (aggregate: string, id: string) => {
				const { events, snapshot } = find(aggregate, id)
				return { event: events[0]?.event, snapshot }
			}
			const confirmations = stored.filter(
				({ stream, snapshot }) =>
					stream.startsWith("ToolConfirmation/") &&
					(snapshot as { readonly state?: { readonly session_id?: unknown } }).state?.session_id ===
						session.id,
			)
			const withStatus = (status: string) => {
				const found = confirmations.find(
					({ snapshot }) =>
						(snapshot as { readonly state: { readonly status: unknown } }).state.status === status,
				)
				if (found === undefined) {
					throw new Error(`No ${status} ToolConfirmation for ${session.id}`)
				}
				return found
			}
			const pending = withStatus("pending")
			const returned = withStatus("returned")
			const automationCreated = find("Automation", automation.body.id).events[0]?.event as {
				readonly session_inputs?: string
			}
			const recorded = {
				revision: execFileSync("git", ["rev-parse", "HEAD"], {
					cwd: REPO_ROOT,
					encoding: "utf8",
				}).trim(),
				agent: created("Agent", agent.id),
				environment: created("Environment", environment.id),
				file: created("File", file.id),
				vault: find("Vault", vault.id).snapshot,
				credential: find("Credential", credential.id).snapshot,
				webhook: find("WebhookEndpoint", webhook.body.id).snapshot,
				session: find("Session", session.id).events[0]?.event,
				automationInputs: automationCreated.session_inputs,
				toolConfirmation: {
					pending: pending.snapshot,
					returned: returned.snapshot,
					event: returned.events.find(
						({ event }) =>
							(event as { readonly _tag: string })._tag === "tool_confirmation.returned",
					)?.event,
				},
			}
			const missing = Object.entries(recorded).filter(([, value]) => value === undefined)
			expect(missing).toEqual([])
			expect(recorded.toolConfirmation.event).toBeDefined()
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
