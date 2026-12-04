import { TurnInput } from "@checkfu/domain/Session/TurnInput.view"
import { RUN_TURN_ACTIVITIES } from "@checkfu/domain/Session/RunTurn.saga"
import { AUTOMATION_RUN_ACTIVITIES } from "@checkfu/domain/Automation/AutomationRunActivities"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import type { DocumentId } from "@earendil-works/pi-durable"
import { expect, it } from "@effect/vitest"
import * as Arbitrary from "effect/Arbitrary"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { ArtifactLinkClaims, linkKey, signLink } from "../src/Content/ArtifactLink.ts"
import { createPiModels } from "../src/Pi/PiModels.ts"
import {
	CHECKFU_PI_DOCS,
	SettledUsage,
} from "@checkfu/cloudflare-harnesses/internal/Pi/PiTurnUsage"
import { createInMemoryPiDurableBackend } from "./helpers/InMemoryPiBackend.ts"
import {
	PersistedServicesLive,
	compareSchemas,
	cutLock,
	readLockFile,
	schemaFingerprint,
	shipBlockers,
	viewProblems,
} from "./persisted/Lock.ts"
import {
	persistedShapes,
	piDocPersistedSchema,
	piDocShapeId,
	registryProblems,
	viewShapeId,
} from "./persisted/Shapes.ts"
import type { PersistedShape } from "./persisted/Shapes.ts"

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

const rejects = (shape: PersistedShape, stored: unknown) =>
	Effect.map(
		Effect.exit(Schema.decodeUnknownEffect(Schema.toCodecJson(shape.schema))(stored)),
		Exit.isFailure,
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
		"finds every event, state, view, saga, and Pi document shape the hosted models declare",
		() =>
			Effect.sync(() => {
				expect(registryProblems()).toEqual([])
				expect(persistedShapes.filter((shape) => shape.kind === "state").length).toBe(21)
				expect(persistedShapes.map((shape) => shape.id)).toEqual(
					expect.arrayContaining([
						"saga-input:Checkfu.RunTurn",
						"command-reply:Checkfu/AdmitSession",
						"state:Checkfu.Automation",
						"event:Checkfu.Automation/automation.fired",
						"scheduled-command:Checkfu.Automation/FireAutomation",
						"command-reply:Checkfu/RunAutomation",
						"command-reply:Checkfu/AdmitAutomation",
						"state:Checkfu.AutomationCapacity",
						"state:Checkfu.WorkflowActionDispatch",
						"event:Checkfu.WorkflowActionDispatch/workflow_action.dispatch_claimed",
						"scheduled-command:Checkfu.WorkflowActionDispatch/ClaimWorkflowActionDispatch",
						"command-reply:Checkfu/ClaimWorkflowActionDispatch",
						"state:Checkfu.SystemContext",
						"state:Checkfu.ModelRequest",
						"state:Checkfu.SessionUsage",
						"event:Checkfu.SystemContext/system_context.appended",
						"event:Checkfu.AutomationCapacity/automation_slot.reserved",
						"event:Checkfu.Session/idempotency_key.claimed",
						"command-reply:Checkfu/ClaimIdempotencyKey",
						"state:Webhooks.WebhookEndpoint",
						"event:Webhooks.WebhookEndpoint/webhook.created",
						"scheduled-command:Webhooks.WebhookEndpoint/ExpirePreviousWebhookSecret",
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
						"view:Vaults.CredentialView@v2",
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
					"closeUnsubmittedTurn",
					"confirmMcpAuthorization",
					"createProviderCredential",
					"customToolFaults",
					"discardWorkspace",
					"dispatchJudgment",
					"eraseSecret",
					"getProviderCredential",
					"importOpenApi",
					"interruptWorkspace",
					"listOutputs",
					"listProviderCredentials",
					"mcpAuthorizationStatus",
					"pauseUsage",
					"prepareWorkspace",
					"putSecret",
					"readOutputs",
					"readSkill",
					"recoverTurn",
					"revokeProviderCredential",
					"runTurn",
					"sealVault",
					"stageMcpAuthorization",
					"startMcpAuthorization",
					"storeRepositoryToken",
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
						"beginModelUsage",
						"settleModelUsage",
						"credentialAccess",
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
						"memoryStat",
						"memoryWrite",
						"sessionArtifactData",
						"sessionArtifactSave",
						"sessionArtifactSourceCheck",
						"sessionFileSave",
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
		"locks every Checkfu Pi document in CHECKFU_PI_DOCS independent of import order and rejects unregistered persisted docs at runtime",
		() =>
			Effect.gen(function* () {
				const registered = persistedShapes
					.filter((shape) => shape.kind === "pi-doc")
					.map((shape) => shape.id)
				const declaredBeforeWorkerImport = CHECKFU_PI_DOCS.map((spec) =>
					piDocShapeId(spec.token.definition.kind),
				)
				expect(Object.isFrozen(CHECKFU_PI_DOCS)).toBe(true)
				expect(registered.toSorted()).toEqual(declaredBeforeWorkerImport.toSorted())
				expect(new Set(declaredBeforeWorkerImport).size).toBe(declaredBeforeWorkerImport.length)

				yield* Effect.promise(() => import("../src/Pi/PiHarnessWorker.ts"))
				const declaredAfterWorkerImport = CHECKFU_PI_DOCS.map((spec) =>
					piDocShapeId(spec.token.definition.kind),
				)
				expect(declaredAfterWorkerImport).toEqual(declaredBeforeWorkerImport)
				expect(registered.toSorted()).toEqual(declaredAfterWorkerImport.toSorted())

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

	it.effect(
		"round-trips the current Pi document envelopes and rejects invalid metadata and values",
		() =>
			Effect.gen(function* () {
				for (const spec of CHECKFU_PI_DOCS) {
					const def = spec.token.definition
					const shape: PersistedShape = {
						id: piDocShapeId(def.kind),
						kind: "pi-doc",
						schema: piDocPersistedSchema(spec),
					}
					for (const stored of yield* storedSamples(shape, 3)) {
						const value = yield* Schema.decodeUnknownEffect(shape.schema)(stored)
						const envelope = yield* Schema.encodeUnknownEffect(shape.schema)(value)
						expect(envelope).toEqual(stored)
						expect(envelope).toMatchObject({
							version: def.version,
							scope: def.scope,
							family: def.family === true,
						})
						if (typeof stored !== "object" || stored === null) {
							throw new Error("Expected a Pi document envelope")
						}
						for (const change of [
							{ scope: "task" },
							{ family: def.family !== true },
							{ version: def.version + 1 },
							{ value: {} },
							{ value: [] },
						]) {
							expect(yield* rejects(shape, { ...stored, ...change })).toBe(true)
						}
					}
				}
				const transformed: PersistedShape = {
					id: piDocShapeId(SettledUsage.definition.kind),
					kind: "pi-doc",
					schema: piDocPersistedSchema({
						token: SettledUsage,
						schema: Schema.Struct({
							count: Schema.FiniteFromString,
							weight: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(42))),
						}),
					}),
				}
				const envelope = { version: 1, scope: "session", family: true }
				expect(yield* rejects(transformed, { ...envelope, value: { count: 1, weight: 42 } })).toBe(
					false,
				)
				for (const value of [
					{ count: "1", weight: 42 },
					{ count: 1 },
					{ count: 1, weight: Number.NaN },
				]) {
					expect(yield* rejects(transformed, { ...envelope, value })).toBe(true)
				}
			}),
	)

	it.effect(
		"checks conversation history and fork semantics in the current Pi document envelope",
		() =>
			Effect.gen(function* () {
				const definition = { kind: "checkfu.test-note", version: 1, scope: "conversation" as const }
				const schema = Schema.Struct({ note: Schema.String })
				expect(() => piDocPersistedSchema({ token: { definition }, schema })).toThrow(
					"history and fork",
				)
				const shape: PersistedShape = {
					id: piDocShapeId(definition.kind),
					kind: "pi-doc",
					schema: piDocPersistedSchema({
						token: { definition: { ...definition, history: "latest", fork: "current" } },
						schema,
					}),
				}
				const stored = {
					version: 1,
					scope: "conversation",
					history: "latest",
					fork: "current",
					family: false,
					value: { note: "test" },
				}
				expect(yield* rejects(shape, stored)).toBe(false)
				expect(yield* rejects(shape, { ...stored, history: "rewindable" })).toBe(true)
				expect(yield* rejects(shape, { ...stored, fork: "initial" })).toBe(true)
			}),
	)
})
