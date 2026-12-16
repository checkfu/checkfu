import * as Cloudflare from "@alchemy.run/cloudflare"
import { WorkflowOutputs, WorkflowOutputRefused } from "@checkfu/domain/Automation"
import type { AutomationStoredOutput } from "@checkfu/sdk/Schemas"
import { MAX_AUTOMATION_RUN_STORED_BYTES } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import { ArtifactBucket, deleteUntilEmpty } from "../Artifacts/ArtifactStore.ts"
import { placedStub, placement, storageScope } from "../Placement.ts"
import type { Rewindable } from "../Recovery/Rewindable.ts"
import { withRewind } from "../Recovery/Rewindable.ts"

const refusal = (error_type: string, message: string) =>
	WorkflowOutputRefused.make({ error_type, message, unrecoverable: false })

const unavailable = refusal(
	"workflow_output_unavailable",
	"The stored workflow output is unavailable.",
)
const erased = refusal("workflow_output_erased", "The workflow output has been erased.")
const unconfirmed = refusal(
	"workflow_output_unconfirmed",
	"The previous result could not be recovered for this step.",
)
const budgetExceeded = refusal(
	"workflow_output_budget_exceeded",
	"The run has exceeded its 8 MiB stored output limit.",
)

const serialize = new TextEncoder()
const decodeOutput = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))

interface RunOutputs {
	readonly sealed: boolean
	readonly bytes: number
	readonly steps: Readonly<Record<string, AutomationStoredOutput>>
}

const emptyRun: RunOutputs = { sealed: false, bytes: 0, steps: {} }
const segment = encodeURIComponent

const ownerKey = (workspace: string, automation: string) =>
	`${segment(workspace)}/${segment(automation)}`
const ownerPrefix = (scope: string, owner: string) => `workflow-output/${segment(scope)}/${owner}/`
const runPrefix = (scope: string, owner: string, run: string) =>
	`${ownerPrefix(scope, owner)}${segment(run)}/`
const objectKey = (scope: string, owner: string, run: string, digest: string) =>
	`${runPrefix(scope, owner, run)}${digest}`

interface WorkflowOutputObjectsShape {
	readonly put: (
		owner: string,
		run: string,
		step: string,
		output: Schema.Json,
	) => Effect.Effect<AutomationStoredOutput, WorkflowOutputRefused, RuntimeContext>
	readonly find: (
		owner: string,
		run: string,
		step: string,
	) => Effect.Effect<AutomationStoredOutput | null, WorkflowOutputRefused, RuntimeContext>
	readonly get: (
		owner: string,
		run: string,
		ref: AutomationStoredOutput,
	) => Effect.Effect<{ output: Schema.Json } | null, WorkflowOutputRefused, RuntimeContext>
	readonly preview: (
		owner: string,
		run: string,
		ref: AutomationStoredOutput,
	) => Effect.Effect<string | undefined, WorkflowOutputRefused, RuntimeContext>
	readonly erase: (
		owner: string,
		run: string | null,
	) => Effect.Effect<void, WorkflowOutputRefused, RuntimeContext>
}

export class WorkflowOutputObjects extends Cloudflare.DurableObject<
	WorkflowOutputObjects,
	WorkflowOutputObjectsShape & Rewindable
>()("WorkflowOutputObjects") {}

export const WorkflowOutputObjectsLive = WorkflowOutputObjects.make(
	withRewind(
		Effect.map(
			Effect.gen(function* () {
				const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
				const { storage } = yield* Cloudflare.DurableObjectState
				const scope = yield* Effect.orDie(storageScope)
				const random = yield* SecureRandom.SecureRandom
				return { bucket, storage, scope, random }
			}),
			({ bucket, storage, scope, random }) =>
				Effect.sync(() => {
					const mutex = Semaphore.makeUnsafe(1)
					const guarded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
						mutex.withPermits(1)(
							effect.pipe(
								Effect.mapError((error) =>
									Schema.is(WorkflowOutputRefused)(error) ? error : unavailable,
								),
							),
						)
					const automationSealed = storage
						.get<boolean>("sealed")
						.pipe(Effect.map((sealed) => sealed === true))
					const runState = (run: string) =>
						storage.get<RunOutputs>(run).pipe(Effect.map((value) => value ?? emptyRun))
					const isErased = (run: string) =>
						Effect.gen(function* () {
							return (yield* automationSealed) || (yield* runState(run)).sealed
						})
					return {
						put: (owner, run, step, output) =>
							guarded(
								Effect.gen(function* () {
									const state = yield* runState(run)
									if (state.sealed || (yield* automationSealed)) {
										return yield* Effect.fail(erased)
									}
									const json = JSON.stringify(output)
									const bytes = serialize.encode(json)
									const digest = yield* Effect.tryPromise({
										try: () => crypto.subtle.digest("SHA-256", bytes),
										catch: () => unavailable,
									})
									const sha256 = Hex.encode(new Uint8Array(digest))
									const existing = Object.hasOwn(state.steps, step) ? state.steps[step] : undefined
									const reference = existing ?? { size_bytes: bytes.byteLength, sha256 }
									const key = objectKey(scope, owner, run, reference.sha256)
									const previous = yield* bucket.head(key)
									if (existing !== undefined && previous?.customMetadata?.ready === "true") {
										return existing
									}
									if (reference.sha256 !== sha256) {
										return yield* Effect.fail(unconfirmed)
									}
									if (existing === undefined) {
										const total = state.bytes + bytes.byteLength
										if (total > MAX_AUTOMATION_RUN_STORED_BYTES) {
											return yield* Effect.fail(budgetExceeded)
										}
										// Persist the step's content address before an R2 write can outlive the activity.
										yield* storage.put(run, {
											...state,
											bytes: total,
											steps: { ...state.steps, [step]: reference },
										} satisfies RunOutputs)
									}
									if (previous?.customMetadata?.ready === "true") {
										return reference
									}
									// After erasure, an interrupted R2 write must have no key version it can replace.
									// An unacknowledged reservation can contain only a unique nonce.
									const reserved =
										previous ??
										(yield* bucket.put(key, yield* random.uuidV4(), {
											onlyIf: { etagDoesNotMatch: "*" },
										}))
									if (reserved === null) {
										return yield* Effect.fail(unconfirmed)
									}
									const written = yield* bucket.put(key, bytes, {
										onlyIf: { etagMatches: reserved.etag },
										sha256,
										customMetadata: { ready: "true", preview: json.slice(0, 256) },
									})
									return written === null ? yield* Effect.fail(unconfirmed) : reference
								}).pipe(Effect.uninterruptible),
							),
						find: (owner, run, step) =>
							guarded(
								Effect.gen(function* () {
									const state = yield* runState(run)
									if (state.sealed || (yield* automationSealed)) {
										return yield* Effect.fail(erased)
									}
									const reference = Object.hasOwn(state.steps, step) ? state.steps[step] : undefined
									if (
										reference === undefined ||
										(yield* bucket.head(objectKey(scope, owner, run, reference.sha256)))
											?.customMetadata?.ready !== "true"
									) {
										return null
									}
									return reference
								}),
							),

						get: (owner, run, ref) =>
							guarded(
								Effect.gen(function* () {
									if (yield* isErased(run)) {
										return null
									}
									const object = yield* bucket.get(objectKey(scope, owner, run, ref.sha256))
									return object === null || object.customMetadata?.ready !== "true"
										? null
										: { output: yield* decodeOutput(yield* object.text()) }
								}),
							),
						preview: (owner, run, ref) =>
							guarded(
								Effect.gen(function* () {
									if (yield* isErased(run)) {
										return undefined
									}
									const object = yield* bucket.head(objectKey(scope, owner, run, ref.sha256))
									return object?.customMetadata?.preview
								}),
							),
						erase: (owner, run) =>
							guarded(
								Effect.gen(function* () {
									if (run === null) {
										yield* storage.put("sealed", true)
									} else {
										yield* storage.put(run, { ...emptyRun, sealed: true } satisfies RunOutputs)
									}
									const prefix =
										run === null ? ownerPrefix(scope, owner) : runPrefix(scope, owner, run)
									yield* deleteUntilEmpty(
										bucket
											.list({ prefix, limit: 1000 })
											.pipe(Effect.map((page) => page.objects.map((object) => object.key))),
										(keys) => bucket.delete(keys),
									)
								}).pipe(Effect.uninterruptible),
							),
					} satisfies WorkflowOutputObjectsShape
				}),
		),
	),
)

export const WorkflowOutputsR2 = WorkflowOutputs.toLayer(
	Effect.gen(function* () {
		const owners = placedStub(yield* WorkflowOutputObjects, yield* placement)
		const runtime = yield* Cloudflare.Worker
		const call = <A>(invoke: Effect.Effect<A, WorkflowOutputRefused, RuntimeContext>) =>
			invoke.pipe(Effect.provideService(RuntimeContext, runtime))
		return {
			put: ({ workspace_id, automation_id, run_id, step, output }) => {
				const key = ownerKey(workspace_id, automation_id)
				return call(owners(key).put(key, run_id, step, output))
			},
			find: ({ workspace_id, automation_id, run_id, step }) => {
				const key = ownerKey(workspace_id, automation_id)
				return call(owners(key).find(key, run_id, step)).pipe(
					Effect.map((reference) => ({ reference })),
				)
			},
			get: ({ workspace_id, automation_id, run_id, reference }) => {
				const key = ownerKey(workspace_id, automation_id)
				return call(owners(key).get(key, run_id, reference)).pipe(
					Effect.map((stored) => ({ stored })),
				)
			},
			preview: ({ workspace_id, automation_id, run_id, reference }) => {
				const key = ownerKey(workspace_id, automation_id)
				return call(owners(key).preview(key, run_id, reference)).pipe(
					Effect.map((preview) => (preview === undefined ? {} : { preview })),
				)
			},
			eraseRun: ({ workspace_id, automation_id, run_id }) => {
				const key = ownerKey(workspace_id, automation_id)
				return call(owners(key).erase(key, run_id)).pipe(Effect.as({}))
			},
			eraseAutomation: ({ workspace_id, automation_id }) => {
				const key = ownerKey(workspace_id, automation_id)
				return call(owners(key).erase(key, null)).pipe(Effect.as({}))
			},
		}
	}),
)
