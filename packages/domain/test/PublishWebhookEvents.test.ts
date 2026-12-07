import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { EMPTY_RESOURCE_METADATA } from "../src/ResourceMetadata.ts"
import { NO_AGENT_SKILLS } from "../src/Agent/AgentSkills.ts"
import { encodeCredentialAuth } from "../src/Vault/VaultTypes.ts"
import { NO_AGENT_TOOLS, NO_MCP_SERVERS } from "../src/Mcp/McpServers.ts"
import * as Domain from "@alchemy.run/domain"
import type { AggregateStore, PolicyStore, ViewStore } from "@alchemy.run/domain/Platform"
import { describe, expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { Agent } from "../src/Agent/Agent.aggregate.ts"
import { AgentId } from "../src/Agent/Agent.id.ts"
import { AgentView } from "../src/Agent/AgentView.view.ts"
import { AgentVersionId } from "../src/Agent/AgentVersion.id.ts"
import { ArtifactId } from "../src/Artifact/Artifact.id.ts"
import { ArtifactBytesKept } from "../src/Artifact/ArtifactBytes.external.ts"
import { FileBytesKept } from "../src/File/FileBytes.external.ts"
import { AutomationId, automationRunId } from "../src/Automation/Automation.id.ts"
import { AUTOMATION_CAPACITY } from "../src/Automation/AutomationCapacity.id.ts"
import { FireAutomation } from "../src/Automation/FireAutomation.command.ts"
import { Automation } from "../src/Automation/Automation.aggregate.ts"
import { MessageText } from "../src/Session/SessionTypes.ts"
import { RecordSessionOutputs } from "../src/Outputs/RecordSessionOutputs.command.ts"
import { SessionOutputs } from "../src/Outputs/SessionOutputs.aggregate.ts"
import { SkipSessionOutputs } from "../src/Outputs/SkipSessionOutputs.command.ts"
import { Checkfu, CheckfuDomainApi, CheckfuHandlersLive } from "../src/Checkfu.model.ts"
import { Environment } from "../src/Environment/Environment.aggregate.ts"
import { EnvironmentId } from "../src/Environment/Environment.id.ts"
import { EnvironmentView } from "../src/Environment/EnvironmentView.view.ts"
import { ListingStore } from "../src/Listing/ListingStore.ts"
import { MemoryStore } from "../src/Memory/MemoryStore.aggregate.ts"
import { MemoryStoreView } from "../src/Memory/MemoryStoreView.view.ts"
import { MemoryStoreId } from "../src/Memory/MemoryStore.id.ts"
import { BoundedAgentId, BoundedEnvironmentId } from "../src/Session/AdmitSession.command.ts"
import { Harness } from "../src/Session/Harness.external.ts"
import { SessionId } from "../src/Session/Session.id.ts"
import { OutputsUnsaved } from "../src/Session/OutputsSaver.external.ts"
import { SessionInputsUnresolved } from "../src/Automation/SessionInputs.external.ts"
import { CredentialSecrets } from "../src/Vault/CredentialSecrets.external.ts"
import { CredentialId } from "../src/Vault/Credential.id.ts"
import { VaultId } from "../src/Vault/Vault.id.ts"
import { Vaults, VaultsApi, VaultsHandlersLive } from "../src/Vaults.model.ts"
import { PublishWebhookEvents, notificationOf } from "../src/Webhook/PublishWebhookEvents.policy.ts"
import {
	WebhookEvents,
	WebhookPublicationEventType,
} from "../src/Webhook/WebhookEvents.external.ts"
import type { WebhookEventPublication } from "../src/Webhook/WebhookEvents.external.ts"
import { urlClaimOf } from "./UrlClaim.ts"

const HarnessStubLayer = Harness.toLayer(
	Effect.succeed({
		interrupt: () => Effect.void,
		storeRepositoryToken: () => Effect.void,
		discardWorkspace: () => Effect.void,
		eraseSession: () => Effect.void,
		runTurn: () =>
			Effect.succeed({
				thinking: null,
				text: "done",
				input_tokens: 5,
				output_tokens: 3,
				stop_reason: { type: "end_turn" as const },
			}),
	}),
)

describe("PublishWebhookEvents policy", () => {
	it.live(
		"replays Agent, Environment and Memory Store facts through views and webhook delivery",
		() => {
			const published: Array<WebhookEventPublication> = []
			const ready = Deferred.makeUnsafe<void>()
			const views = new Map<string, ViewStore>()
			const aggregates = new Map<string, AggregateStore>()
			let publisher: PolicyStore | undefined
			const retainedAgent = Agent.ref("agent_retained")
			const retainedEnvironment = Environment.ref("env_retained")
			const retainedMemory = MemoryStore.ref("memst_retained")
			const at = Date.parse("2026-01-01T00:00:00Z")
			const config = {
				type: "cloud",
				networking: {
					type: "limited",
					allow_mcp_servers: false,
					allow_package_managers: false,
					allowed_hosts: [],
				},
				setup: { script: "printf ready" },
			} as const
			const retained = [
				{
					id: retainedAgent.id,
					origin: "Agent",
					view: "AgentView",
					event: {
						_tag: "agent.created",
						version: 1,
						version_id: "aver_retained",
						name: "Earlier Agent",
						harness: "pi",
						model: { id: "gpt-4o-mini", provider_credential_id: "", effort: "" },
						metadata: EMPTY_RESOURCE_METADATA,
						system: null,
						description: null,
						mcp_servers: "[]",
						tools: "[]",
						skills: "[]",
						subagents: "",
					},
				},
				{
					id: retainedEnvironment.id,
					origin: "Environment",
					view: "EnvironmentView",
					event: {
						_tag: "environment.created",
						version: 1,
						name: "Earlier Environment",
						description: null,
						config,
						metadata: EMPTY_RESOURCE_METADATA,
					},
				},
				{
					id: retainedMemory.id,
					origin: "MemoryStore",
					view: "MemoryStoreView",
					event: {
						_tag: "memory_store.created",
						name: "Earlier Memory Store",
						description: "Retained notes",
						metadata: EMPTY_RESOURCE_METADATA,
					},
				},
			] as const
			const platform = Layer.effect(
				Domain.Platform,
				Effect.map(Domain.Platform, (native) =>
					Domain.Platform.of({
						...native,
						model: (model) =>
							Effect.map(native.model(model), (host) => ({
								...host,
								aggregate: (aggregate, kit) =>
									Effect.tap(host.aggregate(aggregate, kit), (store) =>
										Effect.sync(() => aggregates.set(aggregate.aggregateName, store)),
									),
								view: (view, kit) =>
									Effect.tap(host.view(view, kit), (store) =>
										Effect.sync(() => views.set(view.viewName, store)),
									),
								policy: (policy, kit) =>
									Effect.tap(host.policy(policy, kit), (store) =>
										Effect.sync(() => {
											if (policy === PublishWebhookEvents) {
												publisher = store
											}
										}),
									),
							})),
					}),
				),
			).pipe(Layer.provideMerge(Domain.InMemory))
			const layer = Checkfu.layer(
				CheckfuHandlersLive.pipe(
					Layer.provide([
						ArtifactBytesKept,
						FileBytesKept,
						OutputsUnsaved,
						SessionInputsUnresolved,
						HarnessStubLayer,
						ListingStore.memory,
						Layer.succeed(WebhookEvents, {
							publish: (event) =>
								Effect.gen(function* () {
									published.push(event)
									if (published.length === retained.length) {
										yield* Deferred.succeed(ready, undefined)
									}
								}),
						}),
					]),
				),
			).pipe(Layer.provide(platform))
			return Effect.gen(function* () {
				const policy = publisher
				if (policy === undefined) {
					return yield* Effect.die("Webhook policy is missing")
				}
				for (const { event, id, origin, view } of retained) {
					const projection = views.get(view)
					if (projection === undefined) {
						return yield* Effect.die(`View ${view} is missing`)
					}
					const seed = aggregates.get(origin)?.seed
					if (seed === undefined) {
						return yield* Effect.die(`History for ${origin} is missing`)
					}
					const stream = `${origin}/${id}`
					const envelope = { id, stream, seq: 1, at, commandId: "retained-create" }
					const delivery = { source: stream, seq: 1, origin, envelope, tag: event._tag, event }
					yield* projection.receive(id, [
						{ ...delivery, target: { kind: "view", name: view }, key: id, history: true },
					])
					yield* seed(id, [event])
					yield* policy.receive({
						...delivery,
						target: { kind: "policy", name: "PublishWebhookEvents" },
						key: stream,
					})
				}
				const agents = yield* AgentView
				const environments = yield* EnvironmentView
				const agent = yield* agents.get(retainedAgent, {
					atLeast: { stream: `Agent/${retainedAgent.id}`, version: 1 },
					timeout: "5 seconds",
				})
				const environment = yield* environments.get(retainedEnvironment, {
					atLeast: { stream: `Environment/${retainedEnvironment.id}`, version: 1 },
					timeout: "5 seconds",
				})
				const memory = yield* (yield* MemoryStoreView).get(retainedMemory, {
					atLeast: { stream: `MemoryStore/${retainedMemory.id}`, version: 1 },
					timeout: "5 seconds",
				})
				expect(Option.getOrThrow(memory)).toMatchObject({
					id: retainedMemory.id,
					name: "Earlier Memory Store",
					description: "Retained notes",
					metadata: "{}",
				})
				expect(Option.getOrThrow(agent)).toMatchObject({
					name: "Earlier Agent",
					metadata: "{}",
				})
				expect(Option.getOrThrow(environment)).toMatchObject({
					config,
					metadata: "{}",
				})
				yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))
				expect(published).toEqual(
					expect.arrayContaining(
						retained.map(({ id, event }) => ({
							event_id: `evt_${event._tag.split(".")[0]}_${id}_1`,
							event_type: event._tag,
							resource_type: event._tag.split(".")[0],
							resource_id: id,
							workspace_id: "ws_default",
							occurred_at: at,
						})),
					),
				)
			}).pipe(Effect.provide(layer))
		},
	)

	it("covers the domain publication types together with vault publishing and the test-delivery endpoint", () => {
		const produced = PublishWebhookEvents.definition.on.map(({ tag }) => {
			const event =
				tag === "automation_run.wait_opened"
					? { _tag: tag, automation_id: AutomationId.make("auto_fixture") }
					: tag === "automation.fired" ||
						  tag === "automation.run_started" ||
						  tag === "automation.run_failed" ||
						  tag === "automation.run_skipped" ||
						  tag === "automation.run_completed" ||
						  tag === "automation.run_cancelled"
						? { _tag: tag, trigger: "schedule" as const, run: 1 }
						: { _tag: tag }
			const notification = notificationOf({ source: { id: "fixture" }, event })
			expect(notification, tag).toBeDefined()
			return notification?.event_type
		})
		expect(
			new Set([
				...produced,
				"vault.created",
				"vault.archived",
				"vault.deleted",
				"vault_credential.created",
				"vault_credential.archived",
				"vault_credential.deleted",
				"workspace.created",
				"workspace.archived",
				"workspace.erased",
				"api_key.created",
				"api_key.archived",
				"budget.threshold_reached",
				"budget.exceeded",
				"erasure_job.completed",
				"erasure_job.blocked",
				"vault_credential.reconnect_required",
				"webhook.test",
			]),
		).toEqual(new Set(WebhookPublicationEventType.literals))
	})

	it.effect(
		"forwards committed lifecycle events with deterministic ids and omits artifact publish tokens and agent system prompts",
		() => {
			const published: Array<WebhookEventPublication> = []
			const eventsLayer = Layer.succeed(WebhookEvents, {
				publish: (event) =>
					Effect.sync(() => {
						published.push(event)
					}),
			})
			const layer = Checkfu.layer(
				CheckfuHandlersLive.pipe(
					Layer.provide([
						ArtifactBytesKept,
						FileBytesKept,
						OutputsUnsaved,
						SessionInputsUnresolved,
						eventsLayer,
					]),
					Layer.provide([HarnessStubLayer, ListingStore.memory]),
				),
			).pipe(Layer.provide(Domain.InMemory))

			return Effect.gen(function* () {
				const domain = yield* CheckfuDomainApi.clientInProcess
				const agentId = AgentId.make("agent_pub_1")
				const envId = EnvironmentId.make("env_pub_1")
				const sessionId = SessionId.make("sess_pub_1")
				const artifactId = ArtifactId.make("art_pub_1")
				const uploadedId = ArtifactId.make("art_pub_uploaded")
				const automationId = AutomationId.make("auto_pub_1")
				const automations = yield* Automation

				yield* domain.CreateAgent({
					metadata: EMPTY_RESOURCE_METADATA,
					harness: "pi",
					mcp_servers: NO_MCP_SERVERS,
					tools: NO_AGENT_TOOLS,
					skills: NO_AGENT_SKILLS,
					subagents: "",
					agent_id: agentId,
					workspace_id: DEFAULT_WORKSPACE_ID,
					version_id: AgentVersionId.make("aver_pub_1"),
					name: "Publisher Agent",
					model: { id: "gpt-4o-mini", provider_credential_id: "", effort: "" },
					system: "TOP_SECRET_SYSTEM_PROMPT_SHOULD_NOT_BE_SENT",
					description: "desc",
				})
				yield* domain.CreateEnvironment({
					environment_id: envId,
					workspace_id: DEFAULT_WORKSPACE_ID,
					name: "Publisher Env",
					description: null,
					config: { type: "cloud", networking: { type: "unrestricted" } },
				})
				yield* domain.AdmitSession({
					session_id: sessionId,
					workspace_id: DEFAULT_WORKSPACE_ID,
					agent_id: BoundedAgentId.make(agentId),
					agent_version: 1,
					environment_id: BoundedEnvironmentId.make(envId),
					title: "Session 1",
					mcp_server_credentials: "[]",
					resources: [],
					vault_ids: [],
					metadata: "{}",
				})
				yield* domain.ReserveArtifact({ artifact_id: artifactId })
				yield* domain.CreateArtifact({
					artifact_id: artifactId,
					name: "Report",
					manifest: "a".repeat(64),
					file_count: 1,
					total_bytes: 12,
					capabilities: "",
					made_from: "",
					request: "",
					reservation: 1,
				})
				yield* domain.PublishArtifact({
					artifact_id: artifactId,
					pinned_version: 1,
					token: "pub_secret_token_never_leak",
					access: "",
					grant: "",
				})
				yield* domain.ReserveArtifact({ artifact_id: uploadedId })
				yield* domain.CreateArtifact({
					artifact_id: uploadedId,
					name: "Upload",
					manifest: "a".repeat(64),
					file_count: 1,
					total_bytes: 12,
					capabilities: "",
					made_from: "",
					request: "",
					reservation: 1,
				})
				yield* domain.AddArtifactVersion({
					artifact_id: uploadedId,
					expected_version: 1,
					manifest: "b".repeat(64),
					file_count: 1,
					total_bytes: 5,
					capabilities: "",
					made_from: "",
					request: "",
				})
				yield* domain.AdmitAutomation({
					polling: "",
					graph: "",
					automation_id: automationId,
					workspace_id: DEFAULT_WORKSPACE_ID,
					capacity_id: AUTOMATION_CAPACITY,
					name: "Daily report",
					description: null,
					agent_id: BoundedAgentId.make(agentId),
					agent_version: 1,
					environment_id: BoundedEnvironmentId.make(envId),
					text: MessageText.make("Write a report."),
					schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
				})
				yield* domain.RunAutomation({ automation_id: automationId })
				yield* automations.send(
					new FireAutomation({
						automation_id: automationId,
						activation: 0,
						scheduled_at: 1,
					}),
				)

				const memory_store_id = MemoryStoreId.make("memst_webhooks")
				yield* domain.CreateMemoryStore({
					memory_store_id,
					name: "Reports",
					description: "Stores report context.",
				})
				yield* domain.ArchiveMemoryStore({ memory_store_id })
				yield* domain.ArchiveMemoryStore({ memory_store_id })
				yield* domain.DeleteMemoryStore({ memory_store_id })

				const outputs = yield* SessionOutputs
				yield* outputs.send(
					new RecordSessionOutputs({ session_id: sessionId, turn: 1, files: "", skipped: "" }),
				)
				yield* outputs.send(
					new SkipSessionOutputs({
						session_id: sessionId,
						turn: 2,
						reason: "Saving took too long.",
					}),
				)

				// Allow asynchronous in-memory policy delivery to settle.
				for (let i = 0; i < 10; i++) {
					yield* Effect.yieldNow
				}

				const notifications = JSON.stringify(published)
				expect(notifications).not.toContain("TOP_SECRET_SYSTEM_PROMPT_SHOULD_NOT_BE_SENT")
				expect(notifications).not.toContain("pub_secret_token_never_leak")
				const byType = new Map(published.map((event) => [event.event_type, event]))
				expect(byType.has("agent.created")).toBe(true)
				expect(byType.has("environment.created")).toBe(true)
				expect([...byType.keys()]).not.toContain("session.created")
				const artifactEvents = (id: ArtifactId) =>
					published.flatMap(({ resource_type, resource_id, event_type, event_id }) =>
						resource_type === "artifact" && resource_id === id ? [{ event_type, event_id }] : [],
					)
				expect(artifactEvents(artifactId)).toEqual([
					{ event_type: "artifact.created", event_id: `evt_artifact_${artifactId}_2` },
					{ event_type: "artifact.published", event_id: `evt_artifact_${artifactId}_3` },
				])
				expect(artifactEvents(uploadedId)).toEqual([
					{ event_type: "artifact.created", event_id: `evt_artifact_${uploadedId}_2` },
					{ event_type: "artifact.version_added", event_id: `evt_artifact_${uploadedId}_3` },
				])

				expect(
					published.flatMap(({ event_type, resource_id, resource_type }) =>
						resource_type === "memory_store" ? [{ event_type, resource_id }] : [],
					),
				).toEqual([
					{ event_type: "memory_store.created", resource_id: memory_store_id },
					{ event_type: "memory_store.archived", resource_id: memory_store_id },
					{ event_type: "memory_store.deleted", resource_id: memory_store_id },
				])

				const recorded = published.filter(
					(event) => event.event_type === "session.outputs_recorded",
				)
				expect(
					recorded.map(({ resource_type, resource_id }) => [resource_type, resource_id]),
				).toEqual([
					["session", sessionId],
					["session", sessionId],
				])
				const sessionEventIds = published.flatMap((event) =>
					event.resource_type === "session" ? [event.event_id] : [],
				)
				expect(new Set(sessionEventIds).size).toBe(sessionEventIds.length)
				expect(recorded[0]?.event_id).toBe(`evt_session_outputs_${sessionId}_1`)

				const runEvents = published.filter((event) =>
					event.event_type.startsWith("automation_run."),
				)
				for (const run of [1, 2]) {
					expect(
						runEvents.flatMap((event) =>
							event.resource_id === automationRunId(automationId, run) ? [event.event_type] : [],
						),
					).toEqual(["automation_run.started", "automation_run.succeeded"])
				}
				expect(new Set(runEvents.map((event) => event.event_id)).size).toBe(4)

				const agentEvent = byType.get("agent.created")
				expect(agentEvent?.event_id).toMatch(/^evt_agent_agent_pub_1_\d+$/)
				expect(agentEvent?.resource_id).toBe(agentId)
			}).pipe(Effect.scoped, Effect.provide(layer))
		},
	)

	it.effect(
		"forwards vault and credential lifecycle events including archive/delete cascades without exposing secrets",
		() => {
			const published: Array<WebhookEventPublication> = []
			const eventsLayer = Layer.succeed(WebhookEvents, {
				publish: (event) =>
					Effect.sync(() => {
						published.push(event)
					}),
			})
			const secretsStub = CredentialSecrets.toLayer(
				Effect.succeed({
					put: () => Effect.succeed({ refused: null }),
					erase: () => Effect.void,
					seal: () => Effect.void,
				}),
			)
			const layer = Vaults.layer(
				VaultsHandlersLive.pipe(Layer.provide([ListingStore.memory, eventsLayer, secretsStub])),
			).pipe(Layer.provide(Domain.InMemory))

			return Effect.gen(function* () {
				const domain = yield* VaultsApi.clientInProcess
				const vaultId = VaultId.make("vlt_pub_1")
				const credA = CredentialId.make("vcrd_pub_1")
				const credB = CredentialId.make("vcrd_pub_2")

				yield* domain.CreateVault({
					vault_id: vaultId,
					display_name: "Prod Vault",
				})
				yield* domain.UpdateVault({
					vault_id: vaultId,
					changes: { display_name: "Renamed Vault" },
				})
				yield* domain.CreateCredential({
					vault_id: vaultId,
					credential_id: credA,
					auth: encodeCredentialAuth({
						type: "static_secret",
						scope: { match: "exact", targets: ["https://mcp.example.com/a"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					}),
					display_name: "Cred A",
					url_claim: urlClaimOf(vaultId, "https://mcp.example.com/a"),
				})
				yield* domain.CreateCredential({
					vault_id: vaultId,
					credential_id: credB,
					auth: encodeCredentialAuth({
						type: "static_secret",
						scope: { match: "exact", targets: ["https://mcp.example.com/b"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					}),
					display_name: "Cred B",
					url_claim: urlClaimOf(vaultId, "https://mcp.example.com/b"),
				})
				yield* domain.UpdateCredential({
					vault_id: vaultId,
					credential_id: credA,
					changes: { display_name: "Cred A Renamed" },
				})
				yield* domain.ArchiveCredential({
					vault_id: vaultId,
					credential_id: credA,
					url_claim: urlClaimOf(vaultId, "https://mcp.example.com/a"),
				})
				yield* domain.DeleteCredential({
					vault_id: vaultId,
					credential_id: credA,
					url_claim: urlClaimOf(vaultId, "https://mcp.example.com/a"),
				})
				yield* domain.ArchiveVault({ vault_id: vaultId })
				// Allow ArchiveVault cascade (RetireReleasedCredentials -> CredentialArchived) to settle before DeleteVault.
				for (let i = 0; i < 200; i++) {
					if (
						published.some(
							(e) => e.event_type === "vault_credential.archived" && e.resource_id === credB,
						)
					) {
						break
					}
					yield* Effect.yieldNow
				}
				yield* domain.DeleteVault({ vault_id: vaultId })

				// Wait for async policies (including RetireReleasedCredentials -> PublishVaultWebhookEvents).
				for (let i = 0; i < 200; i++) {
					if (
						published.some((e) => e.event_type === "vault.deleted" && e.resource_id === vaultId) &&
						published.some(
							(e) => e.event_type === "vault_credential.deleted" && e.resource_id === credB,
						)
					) {
						break
					}
					yield* Effect.yieldNow
				}

				const summary = published.map((e) => ({
					event_type: e.event_type,
					resource_type: e.resource_type,
					resource_id: e.resource_id,
					vault_id: e.vault_id,
				}))
				expect(summary).toEqual(
					expect.arrayContaining([
						{
							event_type: "vault.created",
							resource_type: "vault",
							resource_id: vaultId,
							vault_id: undefined,
						},
						{
							event_type: "vault_credential.created",
							resource_type: "vault_credential",
							resource_id: credA,
							vault_id: vaultId,
						},
						{
							event_type: "vault_credential.created",
							resource_type: "vault_credential",
							resource_id: credB,
							vault_id: vaultId,
						},
						{
							event_type: "vault_credential.archived",
							resource_type: "vault_credential",
							resource_id: credA,
							vault_id: vaultId,
						},
						{
							event_type: "vault_credential.deleted",
							resource_type: "vault_credential",
							resource_id: credA,
							vault_id: vaultId,
						},
						{
							event_type: "vault.archived",
							resource_type: "vault",
							resource_id: vaultId,
							vault_id: undefined,
						},
						{
							event_type: "vault_credential.archived",
							resource_type: "vault_credential",
							resource_id: credB,
							vault_id: vaultId,
						},
						{
							event_type: "vault.deleted",
							resource_type: "vault",
							resource_id: vaultId,
							vault_id: undefined,
						},
						{
							event_type: "vault_credential.deleted",
							resource_type: "vault_credential",
							resource_id: credB,
							vault_id: vaultId,
						},
					]),
				)
				expect(published.some((e) => e.event_type.includes("updated"))).toBe(false)
			}).pipe(Effect.scoped, Effect.provide(layer))
		},
	)
})
