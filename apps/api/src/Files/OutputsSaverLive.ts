import { FileId } from "@checkfu/domain/File"
import {
	MAX_OUTPUT_FILES,
	MAX_OUTPUT_REASON_LENGTH,
	encodeSavedOutputs,
	encodeSkippedOutputs,
} from "@checkfu/domain/Outputs"
import type { SavedOutput, SkippedOutput } from "@checkfu/domain/Outputs"
import { OutputsSaver } from "@checkfu/domain/Session"
import type { SessionId } from "@checkfu/domain/Session"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID, FileName, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Mime from "effect/http/Mime"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { HarnessLimits } from "../HarnessCall.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { SessionWorkspaces } from "../Workspace/SessionWorkspaces.ts"
import type { OutputFile } from "../Workspace/SessionOutputs.ts"
import { FileStoreError } from "./FileStore.ts"
import { makeStoreFile } from "./StoreFile.ts"
import type { StoreFileOutcome } from "./StoreFile.ts"

export const OutputsSaveTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/OutputsSaveTimeout",
	{ defaultValue: () => "180 seconds" },
)

const OUTPUTS_READ_BATCH_BYTES = 2 * 1024 * 1024
const OUTPUT_FILE_LOOKUP_CONCURRENCY = 8
const DEFAULT_CONTENT_TYPE = "application/octet-stream"

const SUPERSEDED = "A later turn started before the outputs were read."
const TIMED_OUT = "Saving the outputs took too long."
const FAILED = "The outputs could not be saved."
const CHANGED = "Changed while it was being read."
const UNSTORED = "It could not be stored."
const TAKEN = "Another file already holds its id."

const skippedTurn = (reason: string) => ({ status: "skipped" as const, reason })

type Changed = { readonly _tag: "Changed" }
type Unstored = { readonly _tag: "Unstored" }

const isFileStoreError = (error: unknown): error is FileStoreError =>
	Predicate.isTagged(error, "FileStoreError")

/** Why a stored output is skipped, or undefined when it was stored. */
const skippedReason = (outcome: StoreFileOutcome | Changed | Unstored): string | undefined => {
	switch (outcome._tag) {
		case "Stored":
			return undefined
		case "Changed":
		case "SizeMismatch":
			return CHANGED
		case "Taken":
			return TAKEN
		case "Busy":
		case "Unstored":
			return UNSTORED
	}
}

class OutputsSuperseded extends Schema.TaggedError<
	OutputsSuperseded,
	{ readonly brand: unique symbol }
>()("OutputsSuperseded", {}) {}

class OutputChanged extends Schema.TaggedError<OutputChanged, { readonly brand: unique symbol }>()(
	"OutputChanged",
	{},
) {}

const utf8Encoder = new TextEncoder()
const isFileName = Schema.is(FileName)

export const sessionFileId = (
	digest: Digest.Digest["Service"],
	sessionId: string,
	location:
		| { readonly type: "output"; readonly path: string }
		| { readonly type: "artifact-tool"; readonly directory: string; readonly path: string },
	sha256: string,
): Effect.Effect<FileId> =>
	Effect.map(
		digest.digestHex(
			Digest.sha256,
			utf8Encoder.encode(
				JSON.stringify(
					location.type === "output"
						? ["session", location.type, sessionId, location.path, sha256]
						: ["session", location.type, sessionId, location.directory, location.path, sha256],
				),
			),
		),
		(hash) => FileId.make(`file_${hash.slice(0, 32)}`),
	)

const byPath = (left: { readonly path: string }, right: { readonly path: string }) =>
	left.path < right.path ? -1 : left.path > right.path ? 1 : 0

export const makeOutputsSaver = Effect.gen(function* () {
	const workspaces = yield* SessionWorkspaces
	const sessionClient = yield* SessionClient
	const tenants = yield* TenantClient
	const digest = yield* Digest.Digest
	const storeFile = yield* makeStoreFile
	const webhookEvents = yield* Effect.serviceOption(WebhookEvents)

	const workspaceOf = Effect.fnUntraced(function* (sessionId: SessionId) {
		const meta = yield* sessionClient
			.forSession(sessionId)
			.getMeta()
			.pipe(Effect.catchDefect(() => Effect.succeed(null)))
		const resolved =
			meta !== null && meta.tenantId.length > 0
				? meta.tenantId
				: yield* tenants.resolveSessionWorkspace(sessionId)
		return WorkspaceId.make(resolved || DEFAULT_WORKSPACE_ID)
	})

	const readBytes = (sessionId: string, turn: number, wanted: ReadonlyArray<OutputFile>) =>
		Effect.gen(function* () {
			const read = new Map<string, Uint8Array>()
			let batch: Array<OutputFile> = []
			let batchBytes = 0
			const flush = Effect.gen(function* () {
				const asked = batch
				batch = []
				batchBytes = 0
				if (asked.length === 0) {
					return
				}
				const answered = yield* workspaces.readOutputs(
					sessionId,
					turn,
					asked.map(({ path, size }) => ({ path, size })),
				)
				if (answered === null) {
					return yield* new OutputsSuperseded()
				}
				for (const { path, bytes } of answered) {
					read.set(path, bytes)
				}
			})
			for (const file of wanted) {
				if (batchBytes + file.size > OUTPUTS_READ_BATCH_BYTES) {
					yield* flush
				}
				batch.push(file)
				batchBytes += file.size
			}
			yield* flush
			return read
		})

	const capture = Effect.fn("SessionOutputs.capture")(function* (
		sessionId: SessionId,
		turn: number,
	) {
		const { attempts, baseDelay } = yield* HarnessLimits
		const retryStore = {
			times: attempts - 1,
			schedule: Schedule.exponential(baseDelay).pipe(Schedule.jittered),
		}
		// One output's store is retried on its own; one that keeps failing is skipped by name and the rest are saved.
		const retryingStore =
			(path: string) =>
			<E>(store: Effect.Effect<StoreFileOutcome | Changed, E | FileStoreError>) =>
				store.pipe(
					Effect.filterOrFail(
						(outcome): outcome is Exclude<typeof outcome, { readonly _tag: "Busy" }> =>
							outcome._tag !== "Busy",
						() => new FileStoreError({ cause: "Another save of this file is running." }),
					),
					Effect.retry({
						while: (error) => isFileStoreError(error),
						...retryStore,
					}),
					Effect.catchIf(isFileStoreError, (error) =>
						Effect.as(Effect.logError("Output not saved", path, error.cause), {
							_tag: "Unstored" as const,
						}),
					),
				)
		const listing = yield* workspaces.listOutputs(sessionId, turn)
		if (listing === null) {
			return yield* new OutputsSuperseded()
		}
		if (!listing.ok) {
			return skippedTurn(listing.reason.slice(0, MAX_OUTPUT_REASON_LENGTH))
		}
		const saved: Array<SavedOutput> = []
		const skipped: Array<SkippedOutput> = [...listing.skipped]
		const wanted: Array<OutputFile & { readonly id: FileId }> = []
		const candidates = yield* Effect.forEach(
			listing.files,
			(file) =>
				Effect.gen(function* () {
					const filename = file.path.slice(file.path.lastIndexOf("/") + 1)
					if (!isFileName(filename)) {
						return { file, owner: undefined }
					}
					const id = yield* sessionFileId(
						digest,
						sessionId,
						{ type: "output", path: file.path },
						file.sha256,
					)
					const held = yield* tenants.getFileById(id)
					return { file, owner: { id, held } }
				}),
			{ concurrency: OUTPUT_FILE_LOOKUP_CONCURRENCY },
		)
		for (const { file, owner } of candidates) {
			if (owner === undefined) {
				skipped.push({ path: file.path, reason: "Its name is too long for a file." })
				continue
			}
			const { id, held } = owner
			if (held !== null && held.status === "ready") {
				saved.push({
					path: file.path,
					file_id: id,
					size: held.size,
					sha256: held.sha256,
					content_type: held.content_type,
				})
			} else if (held !== null && held.status === "deleted") {
				skipped.push({ path: file.path, reason: "Its saved file was deleted." })
			} else {
				wanted.push({ ...file, id })
			}
		}
		if (skipped.length > MAX_OUTPUT_FILES) {
			return skippedTurn(`${skipped.length} outputs could not be saved.`)
		}
		const smallWanted = wanted.filter((file) => file.size <= OUTPUTS_READ_BATCH_BYTES)
		const largeWanted = wanted.filter((file) => file.size > OUTPUTS_READ_BATCH_BYTES)
		const read = yield* readBytes(sessionId, turn, smallWanted)
		for (const file of smallWanted) {
			const bytes = read.get(file.path)
			if (
				bytes === undefined ||
				bytes.byteLength !== file.size ||
				(yield* digest.digestHex(Digest.sha256, bytes)) !== file.sha256
			) {
				read.delete(file.path)
				skipped.push({ path: file.path, reason: CHANGED })
			}
		}
		if (skipped.length > MAX_OUTPUT_FILES) {
			return skippedTurn(`${skipped.length} outputs could not be saved.`)
		}
		if (read.size > 0 || largeWanted.length > 0) {
			const workspaceId = yield* workspaceOf(sessionId)
			for (const file of [...smallWanted.filter(({ path }) => read.has(path)), ...largeWanted]) {
				const bytes = read.get(file.path)
				const content_type = Option.getOrElse(
					Mime.getType(`./${file.path}`),
					() => DEFAULT_CONTENT_TYPE,
				)
				let streamFailure: "superseded" | "changed" | undefined
				const inParts = Stream.unfold(0, (offset) => {
					if (offset >= file.size) {
						return Effect.succeed<readonly [Uint8Array, number] | undefined>(undefined)
					}
					const length = Math.min(OUTPUTS_READ_BATCH_BYTES, file.size - offset)
					return workspaces
						.readOutputs(sessionId, turn, [{ path: file.path, size: file.size, offset, length }])
						.pipe(
							Effect.mapError((cause) => new FileStoreError({ cause })),
							Effect.flatMap((answered) => {
								if (answered === null) {
									streamFailure = "superseded"
									return Effect.fail(new FileStoreError({ cause: SUPERSEDED }))
								}
								const chunk = answered[0]
								if (
									answered.length !== 1 ||
									chunk === undefined ||
									chunk.path !== file.path ||
									chunk.bytes.byteLength !== length
								) {
									streamFailure = "changed"
									return Effect.fail(new FileStoreError({ cause: CHANGED }))
								}
								return Effect.succeed<readonly [Uint8Array, number] | undefined>([
									chunk.bytes,
									offset + length,
								])
							}),
						)
				})
				type StreamOutcome = StoreFileOutcome | { readonly _tag: "Changed" }
				const outcome = yield* storeFile(
					{
						id: file.id,
						workspace_id: workspaceId,
						filename: file.path.slice(file.path.lastIndexOf("/") + 1),
						content_type,
						origin: { session_id: sessionId, turn, path: file.path },
						body: bytes === undefined ? inParts : Stream.make(bytes),
						size: file.size,
					},
					{
						verify: (stored) =>
							stored.sha256 === file.sha256 ? Effect.void : Effect.fail(new OutputChanged()),
					},
				).pipe(
					Effect.catchTags({
						OutputChanged: (): Effect.Effect<StreamOutcome> =>
							Effect.succeed({ _tag: "Changed" as const }),
						FileStoreError: (
							error,
						): Effect.Effect<StreamOutcome, FileStoreError | OutputsSuperseded> => {
							if (streamFailure === "superseded") {
								return Effect.fail(new OutputsSuperseded())
							}
							if (streamFailure === "changed") {
								return Effect.succeed({ _tag: "Changed" as const })
							}
							return Effect.fail(error)
						},
					}),
					retryingStore(file.path),
				)
				const reason = skippedReason(outcome)
				if (reason !== undefined) {
					skipped.push({ path: file.path, reason })
					if (skipped.length > MAX_OUTPUT_FILES) {
						return skippedTurn(`${skipped.length} outputs could not be saved.`)
					}
					continue
				}
				saved.push({
					path: file.path,
					file_id: file.id,
					size: file.size,
					sha256: file.sha256,
					content_type,
				})
			}
		}
		const filesText = encodeSavedOutputs(saved.toSorted(byPath))
		const skippedText = encodeSkippedOutputs(skipped.toSorted(byPath))
		if (filesText === undefined || skippedText === undefined) {
			return skippedTurn("The outputs are too many to record.")
		}
		return { status: "saved" as const, files: filesText, skipped: skippedText }
	})

	return {
		save: ({
			session_id,
			turn,
			replies_only,
		}: {
			readonly session_id: SessionId
			readonly turn: number
			readonly replies_only?: true
		}) =>
			Effect.gen(function* () {
				const stub = sessionClient.forSession(session_id)
				const { attempts, baseDelay } = yield* HarnessLimits
				const retry = {
					times: attempts - 1,
					schedule: Schedule.exponential(baseDelay).pipe(Schedule.jittered),
				}
				// The event id names the turn, so a turn announced again is delivered once.
				const announce = (occurredAt: number) =>
					Option.match(webhookEvents, {
						onNone: () => Effect.void,
						onSome: (events) =>
							Effect.flatMap(workspaceOf(session_id), (workspace_id) =>
								events.publish({
									event_id: `evt_session_outputs_${session_id}_${turn}`,
									event_type: "session.outputs_recorded",
									resource_type: "session",
									resource_id: session_id,
									occurred_at: occurredAt,
									workspace_id,
								}),
							).pipe(
								Effect.catchDefect(Effect.fail),
								Effect.retry(retry),
								Effect.catchCause((cause) =>
									Cause.hasInterrupts(cause)
										? Effect.interrupt
										: Effect.logError("Outputs webhook not sent", cause),
								),
							),
					})
				const earlier = yield* stub.getSessionOutputs(turn)
				if (earlier !== null) {
					return yield* announce(earlier.saved_at)
				}
				const outcome =
					replies_only === true
						? { status: "saved" as const, files: "[]", skipped: "[]" }
						: yield* capture(session_id, turn).pipe(
								Effect.retry({
									while: (error) => error._tag !== "OutputsSuperseded",
									...retry,
								}),
								Effect.catchTag("OutputsSuperseded", () => Effect.succeed(skippedTurn(SUPERSEDED))),
								Effect.timeoutOrElse({
									duration: yield* OutputsSaveTimeout,
									orElse: () => Effect.succeed(skippedTurn(TIMED_OUT)),
								}),
								Effect.catchCause((cause) =>
									Cause.hasInterrupts(cause)
										? Effect.interrupt
										: Effect.andThen(
												Effect.logError("Outputs not saved", cause),
												Effect.succeed(skippedTurn(FAILED)),
											),
								),
							)
				const record =
					outcome.status === "saved"
						? stub.putSessionOutputs({
								turn,
								saved_json: outcome.files,
								skipped_json: outcome.skipped,
							})
						: stub.putSessionOutputs({
								turn,
								saved_json: "[]",
								skipped_json: JSON.stringify([{ path: "*", reason: outcome.reason }]),
							})
				const recorded = yield* record.pipe(
					Effect.catchDefect(Effect.fail),
					Effect.retry(retry),
					Effect.orDie,
				)
				yield* announce(recorded.saved_at)
			}).pipe(
				Effect.tapCause((cause) =>
					Cause.hasInterrupts(cause)
						? Effect.void
						: Effect.logError("Outputs outcome not recorded", cause),
				),
				Effect.annotateLogs({ session_id, turn }),
			),
	}
})

export const OutputsSaverLive = OutputsSaver.toLayer(makeOutputsSaver)
