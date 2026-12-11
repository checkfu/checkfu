import {
	ArchiveEnvironmentIfCurrent,
	ArchiveEnvironmentIfCurrentDecision,
	AutomationView,
} from "@checkfu/domain/Automation"
import { environmentMetadata, materializeEnvironmentConfig } from "@checkfu/sdk/EnvironmentDefaults"
import {
	ArchiveEnvironment,
	DeleteEnvironment,
	Environment,
	EnvironmentId,
	EnvironmentNotFound,
	EnvironmentArchivedError,
	CreateEnvironment,
	SetRunnerKey,
	EnvironmentView,
	EnvironmentVersionConflict,
	UpdateEnvironment,
} from "@checkfu/domain/Environment"
import { encodeResourceMetadata, resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import type { EnvironmentSnapshot } from "@checkfu/domain/Environment"
import type { EnvironmentConfig, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import { CheckfuApi } from "./Api.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"
import { setupNetworkingProblem } from "../Workspace/MachineSetup.ts"
import { newRunnerKey, runnerKeyDigest } from "../RunnerKey.ts"
import { RunnerWork } from "../SelfHosted/RunnerWork.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { byResourceName, makeLister } from "./Listing.ts"
import {
	reusedKey,
	archiveAndRead,
	bestEffortAfterCommit,
	commitForStream,
	handled,
	orCommitted,
	readExisting,
	recordedAt,
	reject,
	retryAfterCommit,
} from "./HttpHelpers.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"

const SELF_HOSTED_NETWORKING =
	"A self_hosted environment needs unrestricted networking: its runner reaches the network from your own infrastructure."

const refuseUnsupportedConfig = (config: EnvironmentConfig) => {
	const problem =
		config.type === "self_hosted" && config.networking.type !== "unrestricted"
			? SELF_HOSTED_NETWORKING
			: setupNetworkingProblem(config)
	return problem === undefined ? Effect.void : reject(400, problem)
}

export const EnvironmentReadWaitTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/EnvironmentReadWaitTimeout",
	{ defaultValue: () => "5 seconds" },
)

const publicEnvironment = ({ metadata, ...environment }: EnvironmentSnapshot) => ({
	...environment,
	...resourceMetadataFields(metadata),
})

export const EnvironmentsLive = HttpApiBuilder.group(CheckfuApi, "environments", (handlers) =>
	Effect.gen(function* () {
		const environments = yield* Environment
		const environmentViews = yield* EnvironmentView
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const work = yield* RunnerWork
		const list = yield* makeLister
		const automationViews = yield* AutomationView
		const guardedArchive = yield* ArchiveEnvironmentIfCurrentDecision

		const retrieve = (id: EnvironmentId, workspaceId: WorkspaceId) => {
			const ref = Environment.ref(id)
			return readExisting({
				missingFirst: true,
				current: environmentViews.get(ref),
				missing: Effect.flatMap(environments.get(id), (committed) =>
					committed.status === "" ||
					committed.status === "deleted" ||
					committed.workspace_id !== workspaceId
						? reject(404, `Environment ${id} not found.`)
						: Effect.void,
				),
				projected: Effect.flatMap(EnvironmentReadWaitTimeout, (timeout) =>
					environmentViews.waitFor(ref, { version: { gte: 1 } }, { timeout }),
				),
			})
		}

		const committed = (id: EnvironmentId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const state = yield* environments.get(id)
				if (
					state.status === "" ||
					state.status === "deleted" ||
					state.workspace_id !== workspaceId
				) {
					return yield* reject(404, `Environment ${id} not found.`)
				}
				if (state.created_at === 0 || state.config === null) {
					return yield* retryAfterCommit(`Environment ${id} is not readable yet.`)
				}
				return {
					id,
					type: "environment" as const,
					version: state.version,
					name: state.name,
					description: state.description,
					config: state.config,
					runner_key:
						state.runner_key_created_at === null
							? null
							: { created_at: recordedAt(state.runner_key_created_at) },
					metadata: state.metadata,
					created_at: recordedAt(state.created_at),
					updated_at: recordedAt(state.updated_at),
					archived_at: state.archived_at === null ? null : recordedAt(state.archived_at),
				} satisfies EnvironmentSnapshot
			})

		const readCommitted = (id: EnvironmentId, workspaceId: WorkspaceId) =>
			Effect.asSome(committed(id, workspaceId))

		const archiveCommit = Effect.fnUntraced(function* (
			id: EnvironmentId,
			workspaceId: WorkspaceId,
			version?: number,
		) {
			const head = yield* environments.get(id)
			if (head.status === "" || head.status === "deleted" || head.workspace_id !== workspaceId) {
				return yield* new EnvironmentNotFound({ environment_id: id })
			}
			if (version === undefined) {
				return yield* environments.send(new ArchiveEnvironment({ environment_id: id }))
			}
			const { withArchiveInventory } = yield* Effect.promise(() => import("./ArchiveInventory.ts"))
			const receipt = yield* withArchiveInventory(
				list,
				automationViews,
				{ field: "environment_id", id },
				(inventory, capacityId) =>
					guardedArchive.send(
						new ArchiveEnvironmentIfCurrent({
							environment_id: id,
							expected_version: version,
							inventory,
							capacity_id: capacityId,
						}),
					),
				workspaceId,
			)
			return commitForStream(receipt.commits, `Environment/${id}`)
		})

		const archive = (id: EnvironmentId, workspaceId: WorkspaceId, version?: number) =>
			archiveAndRead(
				id,
				"Environment",
				archiveCommit(id, workspaceId, version),
				(commit) =>
					environmentViews.get(
						Environment.ref(id),
						commit === undefined ? {} : { atLeast: commit },
					),
				committed(id, workspaceId),
			).pipe(Effect.map(publicEnvironment), handled)

		return handlers
			.handle("create", ({ payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const idempotencyKey = headers["idempotency-key"]
					const description = payload.description ?? null
					const config = materializeEnvironmentConfig(payload.config)
					yield* refuseUnsupportedConfig(config)
					const metadata = encodeResourceMetadata(environmentMetadata(payload.metadata))
					const metadataFields = resourceMetadataFields(metadata)
					const identity = yield* createIdentity(digest, random, {
						resource: "environment",

						key: idempotencyKey,
						scope: workspaceCreationScope(workspaceId),
						body: { name: payload.name, description, config, ...metadataFields },
					})
					const id = EnvironmentId.make(identity.id)
					const sendOptions = identity.options
					const receipt = yield* environments
						.send(
							new CreateEnvironment({
								environment_id: id,
								workspace_id: workspaceId,
								name: payload.name,
								description,
								config,
								metadata,
							}),
							sendOptions,
						)
						.pipe(Effect.catchTag("EnvironmentAlreadyExists", () => reusedKey))
					const result = yield* environmentViews
						.get(Environment.ref(id), { atLeast: receipt })
						.pipe(orCommitted(readCommitted(id, workspaceId)))
					const head = Option.getOrNull(result)
					if (head !== null) {
						if (head.version === receipt.reply.version && head.archived_at === null) {
							return publicEnvironment(head)
						}
						return {
							id,
							type: "environment" as const,
							version: receipt.reply.version,
							name: payload.name,
							description,
							config,
							runner_key: null,
							...metadataFields,
							created_at: head.created_at,
							updated_at: head.created_at,
							archived_at: null,
						}
					}
					const latest = yield* environments.get(id)
					if (latest.status === "deleted") {
						if (idempotencyKey !== undefined) {
							const page = yield* environmentViews
								.list(Environment.ref(id), { take: 1, order: "asc" })
								.pipe(orCommitted(retryAfterCommit(`Environment ${id} is not readable yet.`)))
							const created = page.entries[0]
							if (created !== undefined && created.event._tag === "environment.created") {
								return created.state !== null
									? publicEnvironment(created.state)
									: {
											id,
											type: "environment" as const,
											version: receipt.reply.version,
											name: payload.name,
											description,
											config,
											runner_key: null,
											...metadataFields,
											created_at: created.envelope.at,
											updated_at: created.envelope.at,
											archived_at: null,
										}
							}
							return yield* reject(500, "Failed to load created environment.")
						}
						return yield* reject(404, `Environment ${id} was deleted after creation committed.`)
					}
					return yield* reject(500, "Failed to load created environment.")
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					return yield* list(
						"environment",
						{ ...byResourceName(query), workspace_id: workspaceId },
						(id) =>
							retrieve(EnvironmentId.make(id), workspaceId).pipe(Effect.map(publicEnvironment)),
					)
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					return yield* retrieve(params.environment_id, workspaceId).pipe(
						Effect.map(publicEnvironment),
					)
				}).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.environment_id
					const { version, config: input, metadata: patch, ...changes } = payload
					let config =
						input?.networking === undefined ? undefined : materializeEnvironmentConfig(input)
					let metadata: string | undefined
					let expected = version ?? null
					const head = yield* environments.get(id)
					if (
						head.status === "" ||
						head.status === "deleted" ||
						head.workspace_id !== workspaceId
					) {
						return yield* new EnvironmentNotFound({ environment_id: id })
					}
					if (patch !== undefined || (input !== undefined && config === undefined)) {
						if (head.status !== "active") {
							return yield* new EnvironmentArchivedError({ environment_id: id })
						}
						if (version !== undefined && head.version !== version) {
							return yield* new EnvironmentVersionConflict({
								environment_id: id,
								expected_version: version,
								current_version: head.version,
							})
						}
						expected = head.version
						if (input !== undefined && config === undefined && head.config !== null) {
							config = {
								...head.config,
								type: input.type,
								...(input.packages === undefined ? {} : { packages: input.packages }),
								...(input.setup === undefined ? {} : { setup: input.setup }),
							}
						}
						if (patch !== undefined) {
							metadata = yield* applyMetadataPatch(head.metadata, patch, { deleteEmpty: true })
						}
					}
					if (config !== undefined) {
						yield* refuseUnsupportedConfig(config)
					}
					const receipt = yield* environments.send(
						new UpdateEnvironment({
							environment_id: id,
							expected_version: expected,
							changes: {
								...changes,
								...(metadata === undefined ? {} : { metadata }),
								...(config === undefined ? {} : { config }),
							},
						}),
					)
					const result = yield* environmentViews
						.get(Environment.ref(id), { atLeast: receipt })
						.pipe(orCommitted(readCommitted(id, workspaceId)))
					const updatedHead = Option.getOrNull(result)
					if (updatedHead === null) {
						const latest = yield* environments.get(id)
						return latest.status === "deleted"
							? yield* reject(404, `Environment ${id} was deleted after the update committed.`)
							: yield* reject(500, "Failed to load updated environment.")
					}
					if (updatedHead.version === receipt.reply.version && updatedHead.archived_at === null) {
						return publicEnvironment(updatedHead)
					}
					return publicEnvironment(yield* committed(id, workspaceId))
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.environment_id
					const head = yield* environments.get(id)
					if (
						head.status === "" ||
						head.status === "deleted" ||
						head.workspace_id !== workspaceId
					) {
						return yield* new EnvironmentNotFound({ environment_id: id })
					}
					const receipt = yield* environments.send(new DeleteEnvironment({ environment_id: id }))
					yield* environmentViews
						.get(Environment.ref(id), { atLeast: receipt })
						.pipe(bestEffortAfterCommit)
					return { id, type: "environment_deleted" as const }
				}).pipe(handled),
			)
			.handle("archive", ({ params, query }) =>
				Effect.flatMap(CurrentWorkspace, (workspaceId) =>
					archive(params.environment_id, workspaceId, query.version),
				),
			)
			.handle("createRunnerKey", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.environment_id
					const head = yield* environments.get(id)
					if (
						head.status === "" ||
						head.status === "deleted" ||
						head.workspace_id !== workspaceId
					) {
						return yield* new EnvironmentNotFound({ environment_id: id })
					}
					const key = yield* newRunnerKey(random)
					const receipt = yield* environments.send(
						new SetRunnerKey({ environment_id: id, digest: yield* runnerKeyDigest(digest, key) }),
					)
					if (receipt.reply.created_at === null) {
						return yield* reject(500, "Failed to record the runner key.")
					}
					yield* environmentViews
						.get(Environment.ref(id), { atLeast: receipt })
						.pipe(bestEffortAfterCommit)
					return {
						type: "runner_key" as const,
						environment_id: id,
						key,
						created_at: recordedAt(receipt.reply.created_at),
					}
				}).pipe(handled),
			)
			.handle("listRunners", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.environment_id
					const head = yield* environments.get(id)
					if (
						head.status === "" ||
						head.status === "deleted" ||
						head.workspace_id !== workspaceId
					) {
						return yield* new EnvironmentNotFound({ environment_id: id })
					}
					const seen =
						head.config?.type === "self_hosted"
							? yield* work
									.runners(id)
									.pipe(
										Effect.catchTag("HarnessCallFailed", () =>
											reject(503, "Runner status is unavailable right now; retry."),
										),
									)
							: []
					return {
						type: "environment_runners" as const,
						environment_id: id,
						data: seen.map((runner) => ({
							type: "environment_runner" as const,
							id: runner.id,
							last_seen_at: recordedAt(runner.last_seen),
						})),
					}
				}).pipe(handled),
			)
			.handle("deleteRunnerKey", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.environment_id
					const current = yield* environments.get(id)
					if (
						current.status === "" ||
						current.status === "deleted" ||
						current.workspace_id !== workspaceId
					) {
						return yield* new EnvironmentNotFound({ environment_id: id })
					}
					const receipt = yield* environments.send(
						new SetRunnerKey({ environment_id: id, digest: "" }),
					)
					const result = yield* environmentViews
						.get(Environment.ref(id), { atLeast: receipt })
						.pipe(orCommitted(readCommitted(id, workspaceId)))
					const head = Option.getOrNull(result)
					return publicEnvironment(
						head !== null && head.runner_key === null ? head : yield* committed(id, workspaceId),
					)
				}).pipe(handled),
			)
	}),
)
