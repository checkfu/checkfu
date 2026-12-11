import { TurnInput, RUN_TURN_ACTIVITIES } from "@checkfu/domain/Session"
import { AUTOMATION_RUN_ACTIVITIES } from "@checkfu/domain/Automation"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import type { DocumentId } from "@earendil-works/pi-durable"
import { expect, it } from "@effect/vitest"
import * as Arbitrary from "effect/Arbitrary"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { ArtifactLinkClaims, linkKey, signLink } from "../src/Content/ArtifactLink.ts"
import { createPiModels } from "../src/Pi/PiModels.ts"
import { harnessStorageManifest } from "@checkfu/harnesses/storage-manifest"
import { createInMemoryPiDurableBackend } from "@checkfu/harnesses/testing/pi"
import {
	PersistedServicesLive,
	compareSchemas,
	cutLock,
	readLockFile,
	schemaFingerprint,
	shipBlockers,
	viewProblems,
} from "../persisted/Lock.ts"
import { persistedShapes, registryProblems, viewShapeId } from "../persisted/Shapes.ts"
import type { PersistedShape } from "../persisted/Shapes.ts"

const storedSamples = (
	shape: PersistedShape,
	count: number,
): Effect.Effect<ReadonlyArray<unknown>> =>
	Arbitrary.sampleEffect(Arbitrary.schema(shape.schema), { count, seed: shape.id }).pipe(
		Effect.flatMap((values) =>
			Effect.forEach(values, (value) =>
				Schema.encodeUnknownEffect(Schema.toCodecJson(shape.schema))(value),
			),
		),
		Effect.orDie,
	)

it("lists added, removed and changed digests in stable ID order", () => {
	expect(
		compareSchemas(
			{ untouched: "same", removed: "old", changed: "before" },
			{ z_added: "new", changed: "after", untouched: "same", a_added: "new" },
		),
	).toEqual({ added: ["a_added", "z_added"], removed: ["removed"], changed: ["changed"] })
	expect(compareSchemas({ a: "1" }, { a: "1" })).toEqual({ added: [], removed: [], changed: [] })
})

it("lets a view change shape only when its version increased", () => {
	const version = TurnInput.definition.version ?? 0
	const id = viewShapeId("Checkfu", "TurnInput", version)
	const later = viewShapeId("Checkfu", "TurnInput", version + 1)
	expect(persistedShapes.map((shape) => shape.id)).toContain(id)
	expect(viewProblems({ [id]: "a" }, { [id]: "a" })).toEqual([])
	expect(viewProblems({ [id]: "a" }, { [later]: "b" })).toEqual([])
	expect(viewProblems({ [id]: "a" }, {})).toEqual([])
	expect(viewProblems({ "event:X/y": "a" }, { "event:X/y": "b" })).toEqual([])
	const stale = viewProblems({ [id]: "a" }, { [id]: "b" })
	expect(stale).toEqual([expect.stringContaining("without a new version")])
	expect(stale[0]).toContain("Bump the view's `version`")
	expect(viewProblems({ [later]: "a" }, { [id]: "a" })).toEqual([
		expect.stringContaining("only ever increases"),
	])
})

it.layer(PersistedServicesLive, { excludeTestServices: true })("persisted shapes", (it) => {
	it.effect(
		"finds every persisted event, state, view, saga, and Pi document shape Checkfu Server deploys",
		() =>
			Effect.sync(() => {
				expect(registryProblems()).toEqual([])
				expect(persistedShapes.filter((shape) => shape.kind === "state").length).toBe(38)
				expect(persistedShapes.map((shape) => shape.id)).toEqual(
					expect.arrayContaining([
						"state:Vaults.McpEventSubscription",
						"state:Checkfu.McpEventFiring",
						"saga-input:Checkfu.RunTurn",
						"command-reply:Checkfu/AdmitSession",
						"state:Checkfu.Automation",
						"event:Checkfu.Automation/automation.fired",
						"scheduled-command:Checkfu.Automation/FireAutomation",
						"command-reply:Checkfu/RunAutomation",
						"command-reply:Checkfu/AdmitAutomation",
						"state:Checkfu.AutomationCapacity",
						"state:Checkfu.AutomationDraft",
						"event:Checkfu.AutomationDraft/automation_draft.saved",
						"event:Checkfu.AutomationDraft/automation_draft.published",
						"event:Checkfu.AutomationDraft/automation_draft.restored",
						"event:Checkfu.AutomationDraft/automation_draft.sealed",
						"state:Checkfu.AutomationSamplePin",
						"event:Checkfu.AutomationSamplePin/automation_sample_pin.changed",
						"event:Checkfu.AutomationSamplePin/automation_sample_pin.sealed",
						"state:Checkfu.AutomationRunDelivery",
						"event:Checkfu.AutomationRunDelivery/automation_run.recovery_queued",
						"event:Checkfu.AutomationRunDelivery/automation_run.delivery_sealed",
						"state:Checkfu.AutomationSessionCursors",
						"event:Checkfu.AutomationSessionCursors/automation_session_cursors.claimed",
						"event:Checkfu.AutomationSessionCursors/automation_session_cursors.sealed",
						"event:Checkfu.AutomationSessionCursors/automation_session_cursors.settled",
						"event:Checkfu.AutomationSessionCursors/automation_session_cursors.staged",
						"state:Checkfu.AutomationState",
						"event:Checkfu.AutomationState/automation_state.committed",
						"event:Checkfu.AutomationState/automation_state.reset",
						"event:Checkfu.AutomationState/automation_state.sealed",
						"state:Checkfu.WorkflowActionDispatch",
						"state:Checkfu.WorkflowFork",
						"event:Checkfu.WorkflowFork/workflow_fork.opened",
						"event:Checkfu.WorkflowFork/workflow_fork.joined",
						"state:Checkfu.WorkflowForkBranch",
						"event:Checkfu.WorkflowForkBranch/workflow_fork_branch.settled",
						"state:Checkfu.WorkflowStepBudget",
						"event:Checkfu.WorkflowStepBudget/workflow_step_budget.steps_reserved",
						"event:Checkfu.WorkflowActionDispatch/workflow_action.dispatch_claimed",
						"scheduled-command:Checkfu.WorkflowActionDispatch/ClaimWorkflowActionDispatch",
						"command-reply:Checkfu/ClaimWorkflowActionDispatch",
						"state:Checkfu.SystemContext",
						"state:Checkfu.ModelRequest",
						"state:Checkfu.SessionAutomationSlots",
						"state:Checkfu.SessionUsage",
						"event:Checkfu.SystemContext/system_context.appended",
						"event:Checkfu.AutomationCapacity/automation_slot.reserved",
						"event:Checkfu.Session/idempotency_key.claimed",
						"command-reply:Checkfu/ClaimIdempotencyKey",
						"state:Webhooks.WebhookEndpoint",
						"event:Webhooks.WebhookEndpoint/webhook.created",
						"scheduled-command:Webhooks.WebhookEndpoint/ExpirePreviousWebhookSecret",
						"state:Workspaces.Workspace",
						"event:Workspaces.Workspace/workspace.created",
						"event:Workspaces.Workspace/workspace.erased",
						"state:ApiKeys.ApiKey",
						"event:ApiKeys.ApiKey/api_key.created",
						"event:ApiKeys.ApiKey/api_key.archived",
						"webhook-record:delivery",
						"state:Vaults.Vault",
						"state:Vaults.Credential",
						"state:Vaults.CredentialUrlClaim",
						"event:Vaults.CredentialUrlClaim/vault_credential_url.claimed",
						"event:Vaults.Vault/vault.credential_released",
						"event:Vaults.Credential/vault_credential.secret_erased",
						"event:Vaults.Vault/vault.credential_attached",
						"event:Vaults.Credential/vault_credential.created",
						"command-reply:Vaults/CreateCredential",
						"view:Vaults.CredentialView@v5",
						"state:Checkfu.MemoryStore",
						"state:Checkfu.Memory",
						"event:Checkfu.Memory/memory.written",
						"event:Checkfu.MemoryStore/memory_store.memory_added",
						"command-reply:Checkfu/WriteMemory",
						"pi-doc:checkfu.active-usage",
						"pi-doc:checkfu.operation-turn",
						"pi-doc:checkfu.settled-usage",
						"pi-doc:checkfu.session-system-context",
					]),
				)
			}),
	)

	it.effect("ships the exact current persisted schemas", () =>
		Effect.gen(function* () {
			expect(yield* shipBlockers(yield* readLockFile)).toEqual([])
		}),
	)
})

it.layer(PersistedServicesLive, { excludeTestServices: true })("persisted shape lock", (it) => {
	it.effect("blocks a production deploy until the lock covers the current shapes", () =>
		Effect.gen(function* () {
			const shipped = yield* cutLock("shipped", "2026-01-01T00:00:00.000Z")
			expect(Object.keys(shipped.schemas)).toHaveLength(persistedShapes.length)
			expect(yield* shipBlockers(shipped)).toEqual([])

			const added: PersistedShape = {
				id: "event:Sessions.session.example_added",
				kind: "event",
				schema: Schema.Struct({ note: Schema.String }),
			}
			expect(yield* shipBlockers(shipped, [...persistedShapes, added])).toEqual([
				'Persisted shapes changed since "shipped".',
			])
			expect(yield* shipBlockers(shipped, persistedShapes.slice(1))).toEqual([
				'Persisted shapes changed since "shipped".',
			])
		}),
	)

	it.effect("treats any schema change as a change", () =>
		Effect.gen(function* () {
			const shape = persistedShapes.find((candidate) => candidate.kind === "event")
			if (shape === undefined) {
				return expect.unreachable("no event shape is registered")
			}
			const narrowed = (schema: Schema.Top): PersistedShape => ({
				...shape,
				schema: schema as unknown as PersistedShape["schema"],
			})
			expect(
				yield* schemaFingerprint(narrowed(Schema.Struct({ status: Schema.Literals(["a", "b"]) }))),
			).not.toBe(
				yield* schemaFingerprint(narrowed(Schema.Struct({ status: Schema.Literals(["a"]) }))),
			)

			const shipped = yield* cutLock("shipped", "2026-01-01T00:00:00.000Z")
			const older = { ...shipped, schemas: { ...shipped.schemas, [shape.id]: "an older schema" } }
			expect(yield* shipBlockers(older)).toEqual(['Persisted shapes changed since "shipped".'])
		}),
	)

	it.effect("tracks the payloads of all scheduled webhook fan-out callbacks", () =>
		Effect.sync(() => {
			const pageId = "webhook-callback:WebhookFanout/fanoutPage"
			const retryId = "webhook-callback:WebhookFanout/retrySubscriber"
			const callbacks = persistedShapes.filter(({ kind }) => kind === "webhook-callback")
			expect(callbacks.map(({ id }) => id)).toEqual([pageId, retryId])
			expect(
				registryProblems(persistedShapes.filter(({ kind }) => kind !== "webhook-callback")),
			).toEqual(["no webhook-callback shape was found"])
		}),
	)

	it.effect("locks the name of every policy an aggregate feeds", () =>
		Effect.sync(() => {
			expect(persistedShapes.map((shape) => shape.id)).toEqual(
				expect.arrayContaining([
					"policy-delivery:Checkfu.SaveSessionOutputs/Session",
					"policy-delivery:Checkfu.ReleaseArtifactBytes/Artifact",
				]),
			)
		}),
	)

	it.effect("locks the arguments and the result of every call between the Workers", () =>
		Effect.sync(() => {
			expect(
				persistedShapes
					.filter((shape) => shape.kind === "harness-call")
					.map((shape) => shape.id)
					.toSorted(),
			).toEqual(
				[
					"abortTurn",
					"answerCall",
					"checkpointWorkspace",
					"closeUnsubmittedTurn",
					"cloudflareDecisionAvailable",
					"confirmMcpAuthorization",
					"createProviderCredential",
					"customToolFaults",
					"deleteProviderCredential",
					"discardWorkspace",
					"dispatchCloudflareDecision",
					"dispatchJudgment",
					"dispatchWorkflowModel",
					"eraseConversation",
					"eraseSecret",
					"getProviderCredential",
					"heartbeatWork",
					"importOpenApi",
					"interruptWorkspace",
					"leasedWork",
					"leaseWork",
					"listOutputs",
					"listRunners",
					"listProviderCredentials",
					"mcpAuthorizationStatus",
					"modelAcceptsImages",
					"oauthSummary",
					"pauseUsage",
					"prepareWorkspace",
					"putOAuthSecret",
					"putSecret",
					"readOutputs",
					"readSkill",
					"recoverTurn",
					"reportWork",
					"runTurn",
					"sealVault",
					"stageMcpAuthorization",
					"startMcpAuthorization",
					"storeRepositoryToken",
					"updateProviderCredential",
				]
					.flatMap((method) => [
						`harness-call:PiHarness.${method}/args`,
						`harness-call:PiHarness.${method}/result`,
					])
					.toSorted(),
			)
		}),
	)

	it.effect("locks the artifact files in R2 and the marks each owner object keeps", () =>
		Effect.sync(() => {
			const idsOf = (kind: PersistedShape["kind"]) =>
				persistedShapes
					.filter((shape) => shape.kind === kind)
					.map((shape) => shape.id)
					.toSorted()
			expect(idsOf("artifact-object")).toEqual(["artifact-object:manifest"])
			expect(idsOf("artifact-marks")).toEqual([
				"artifact-marks:ArtifactObjects/marks",
				"artifact-marks:FileObjects/marks",
			])
		}),
	)

	it.effect("locks viewing link claims and every call another Worker makes to the API", () =>
		Effect.gen(function* () {
			const idsOf = (kind: PersistedShape["kind"]) =>
				persistedShapes
					.filter((shape) => shape.kind === kind)
					.map((shape) => shape.id)
					.toSorted()
			expect(idsOf("signed-link")).toEqual(["signed-link:ArtifactLink/claims"])
			expect(idsOf("api-call")).toEqual(
				[
					"api-call:Api.artifactData/args",
					"api-call:Api.artifactData/error",
					"api-call:Api.artifactData/result",
					"api-call:Api.resolveArtifactVersion/args",
					"api-call:Api.resolveArtifactVersion/error",
					"api-call:Api.resolveArtifactVersion/result",
					"api-call:Api.resolvePublication/args",
					"api-call:Api.resolvePublication/error",
					"api-call:Api.resolvePublication/result",
					...[
						"artifactFiles",
						"artifactMounts",
						"artifactRead",
						"authorizePublicationAccess",
						"beginModelUsage",
						"checkCatalogCredential",
						"settleModelUsage",
						"credentialAccess",
						"credentialReconnectRequired",
						"dropWorkBody",
						"confirmMcpAuthorization",
						"mcpAuthorizationStatus",
						"previewMcpTools",
						"previewOpenApi",
						"stageMcpAuthorization",
						"startMcpAuthorization",
						"machineCredentials",
						"memoryList",
						"memoryMounts",
						"memoryRead",
						"memoryReadRange",
						"memoryRemove",
						"memoryReplace",
						"memoryStat",
						"memoryWrite",
						"sessionArtifactData",
						"sessionAutomationMcp",
						"sessionArtifactSave",
						"sessionArtifactSourceCheck",
						"sessionFileSave",
						"storeWorkBody",
						"takeWorkBody",
					].flatMap((method) => [`api-call:Api.${method}/args`, `api-call:Api.${method}/result`]),
				].toSorted(),
			)
			const claims = "signed-link:ArtifactLink/claims"
			const shape = persistedShapes.find((candidate) => candidate.id === claims)
			const mac = yield* Mac.Mac
			const key = yield* Effect.orDie(linkKey("lock"))
			for (const sample of yield* storedSamples(shape as PersistedShape, 8)) {
				const decoded = yield* Effect.orDie(Schema.decodeUnknownEffect(ArtifactLinkClaims)(sample))
				const [carried = ""] = (yield* signLink(mac, key, decoded)).split(".")
				expect(Result.getOrUndefined(Base64Url.decodeString(carried))).toBe(sample)
			}
		}).pipe(Effect.provide(Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)))),
	)

	it.effect("derives the activity lock from the steps both sagas execute", () =>
		Effect.sync(() => {
			const steps = persistedShapes
				.filter((shape) => shape.kind === "saga-step")
				.map((shape) => shape.id)
			const declared = [
				...Object.values(RUN_TURN_ACTIVITIES).map(
					(activity) => `saga-step:Checkfu.RunTurn/${activity.name}`,
				),
				...Object.values(AUTOMATION_RUN_ACTIVITIES).map(
					(activity) => `saga-step:Checkfu.ExecuteAutomationRun/${activity.name}`,
				),
			]
			expect(steps.toSorted()).toEqual(declared.toSorted())
		}),
	)

	it.effect(
		"locks each installed Pi document before loading the Worker and catches unregistered writes",
		() =>
			Effect.gen(function* () {
				const registered = persistedShapes
					.filter((shape) => shape.kind === "pi-doc")
					.map((shape) => shape.id)
				const documentShapeIds = () =>
					harnessStorageManifest.filter((shape) => shape.kind === "pi-doc").map((shape) => shape.id)
				const beforeImport = documentShapeIds()
				expect(registered.toSorted()).toEqual(beforeImport.toSorted())
				expect(new Set(beforeImport).size).toBe(beforeImport.length)

				yield* Effect.promise(() => import("../src/Harness/SessionHostWorker.ts"))
				expect(documentShapeIds()).toEqual(beforeImport)

				const backend = yield* Effect.acquireRelease(
					Effect.promise(() =>
						createInMemoryPiDurableBackend(
							createPiModels({ openai: Redacted.make("sk-test"), anthropic: null }),
						),
					),
					(b) => Effect.promise(() => b.close()),
				)
				yield* Effect.promise(() =>
					expect(
						backend.storage.commit(
							[
								[
									{
										type: "document.create",
										record: {
											id: 9999 as DocumentId,
											kind: "checkfu.unregistered-secret-doc",
											scope: { kind: "session" },
										},
										content: { kind: "base", version: 1, value: { ok: true } },
									},
								],
							],
							() => undefined,
							BACKGROUND_CONTEXT,
						),
					).rejects.toThrow(/Unregistered Pi durable document/),
				)
			}),

		30_000,
	)
})
