import { READ_ONLY_WORKSPACE_TOOLS, toolResultFilePath } from "@checkfu/pi/workspace"
import type { RunVerification, RunVerifyStep } from "@checkfu/pi/session-protocol"
import { hasPublicHost } from "@checkfu/sdk/WebhookUrl"
import { isToolResultFileName } from "./ToolResultFileName.ts"
import {
	MAX_WAKING_PROCESSES,
	SCRIPT_OUTPUT,
	SESSION_STATE_IGNORE,
	WORKING_DIRECTORY,
	hostFolderPath,
} from "./WorkspacePolicy.ts"
import * as Clock from "effect/Clock"
import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	AgentGitIdentity,
	DEFAULT_MACHINE_MAX_AWAKE_SECONDS,
	RunnerMounts,
} from "@checkfu/sdk/Schemas"
import type { EnvironmentBuild, EnvironmentConfig } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import type { Workspace } from "@cloudflare/computer"
import type { MachineScript, WakeHold } from "./ProcessTools.ts"
import type { createPiTools } from "@cloudflare/computer/tools/pi-ai"
import { makeCallback } from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Duration from "effect/Duration"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Predicate from "effect/Predicate"
import * as Stream from "effect/Stream"
import { ArtifactBucket } from "../Artifacts/ArtifactBucket.ts"
import { Connection } from "../Connection/Connection.do.ts"
import {
	CustodyCipher,
	canSealCustody,
	holderSweep,
	rewrapCustodyValue,
} from "../Connection/CustodyCipher.ts"
import type {
	CustodyCipherService,
	CustodyHolderSweep,
	CustodyRewrapDirection,
	CustodyRewrapResult,
} from "../Connection/CustodyCipher.ts"
import { placedStub, placement } from "../Placement.ts"
import { RepoLineageDO, RepoWorker } from "../Repo/RepoWorkerDef.ts"
import { SandboxError, Sandboxes, machineIdle, machineSizeOf } from "../Sandbox/Sandboxes.ts"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"
import { SelfHostedWorkFailed } from "../SelfHosted/SelfHostedPlatform.ts"
import { SelfHostedSandboxes } from "../SelfHosted/SelfHostedSandboxes.ts"
import { NO_RUNNER } from "../SelfHosted/WorkQueue.ts"
import {
	machineEnvironment,
	machinePlaceholders,
	withMachineCredentials,
} from "./MachineCredentials.ts"
import type { MachineCredentialBinding } from "./MachineCredentials.ts"
import {
	createMachineEgress,
	createWorkspaceFetch,
	isAllowedHost,
	notAllowed,
	pinnedAllowedHosts,
} from "./MachineEgress.ts"
import {
	GITHUB_HOST,
	cloneDepthOf,
	cloneNotes,
	cloneRepository,
	codingArtifacts,
	githubApiBaseUrl,
	githubBaseUrl,
	keepClone,
	outputOf,
	repositoryEnvironment,
	REPOSITORY_TOKEN_MISSING,
	repositoryTokenGate,
	enforceRepositoryAccess,
	ownTokenRepository,
	vaultCredentialAnswer,
	withRepositoryCredentials,
} from "./Repositories.ts"
import { ApiWorker, bindApiAs } from "../Api.ts"
import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT, SKILL_MOUNT_ROOT } from "@checkfu/domain/Session"
import { makeArtifactMount, makeFilesMount } from "./ArtifactMount.ts"
import { lstatInSandbox, makeSandboxMount, makeSandboxOutputFiles } from "./SandboxMount.ts"
import { withMachineGrep } from "./SandboxGrep.ts"
import type { SessionArtifacts } from "./SessionArtifacts.ts"
import { makeSessionMemory } from "./SessionMemory.ts"
import {
	makeSessionOutputs,
	makeStoredOutputFiles,
	SESSION_OUTPUTS_PATH,
} from "./SessionOutputs.ts"
import type { OutputBytes, OutputFiles, OutputRead, OutputsListing } from "./SessionOutputs.ts"
import { makeTurnFence } from "./WorkspaceFence.ts"
import type { FencedTurn, TurnToken, WorkspaceTaskId } from "./WorkspaceFence.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import type { CommitRecord, RefMerge } from "../Repo/RepoStore.ts"
import { makeRepoWorkspaceDisk } from "./RepoWorkspaceDisk.ts"
import type { WorkspaceCheckpointStore } from "./RepoWorkspaceDisk.ts"
import { hasSetup, machineSetupOf, runSetup } from "./MachineSetup.ts"
import type { LayerBuildOutcome } from "./EnvironmentLayers.ts"
import type { MachineSetupPlan, SetupOutcome } from "./MachineSetup.ts"
import {
	COUNTED_WORK_MS,
	MACHINE_USE_KEYS,
	MACHINE_USE_REPORT_MS,
	makeMachineUses,
	unreportedStretches,
} from "./MachineUse.ts"
import type { AwakeMachine, MachineUse } from "./MachineUse.ts"
import {
	layerStatus,
	layerSnapshot,
	saveLayerSnapshot,
	forgetLayerSnapshot,
	trackLayerBuild,
	buildLayer,
	layerBuildKey,
	layerStoreOf,
	provisionFromLayer,
} from "./EnvironmentLayers.ts"
import { storeInParts } from "./PartUpload.ts"
import {
	AGENT_COMMIT,
	MACHINE,
	isMachineStartFailed,
	makeWorkspaceMachine,
} from "./WorkspaceMachine.ts"
import type { StoredFiles } from "./WorkspaceMachine.ts"
import { restoreWorkspace } from "./WorkspaceRestore.ts"
import type { SubagentWorkspace } from "./SubagentFiles.ts"
import { copyMountedFile } from "./WorkspaceInput.ts"
import { pinWorkspaceEnvironment } from "./WorkspaceShapes.ts"
import type {
	MachineStatus,
	ProcessAnswer,
	ProcessCall,
	RepositoryMount,
	WorkspaceEnvironment,
	WorkspacePreparation,
	WorkspaceRestore,
} from "./WorkspaceShapes.ts"
import { MEMORY_UNREAD, makeMachineMounts } from "./MachineMounts.ts"
import {
	loadSessionMountPlan,
	makeSessionMemoryWriteBack,
	withLeftOutMounts,
	withNotSavedMemory,
} from "./MountMaterializer.ts"
import { makeWorkspaceAgentClient, sandboxAgentTransport } from "./WorkspaceAgentBridge.ts"
import { purgeTables } from "./WorkspaceStorage.ts"
import {
	MAX_COMMIT_BODY_BYTES,
	makeWorkspaceStorageProxy,
	workspaceAgentSaves,
} from "./WorkspaceStorageProxy.ts"
import {
	afterLocalWrite,
	localAhead,
	localIsWorkspace,
	checkpointLocalWorkspace,
} from "./LocalWorkspaceSave.ts"
import type { LocalSave } from "./LocalWorkspaceSave.ts"
import { PENDING_SAVE_RETRY_MS, checkpointSave, finishPendingSave } from "./WorkspaceSave.ts"
import {
	applyEdit,
	editMessage,
	editRefusal,
	machineWriteRefusal,
	writeFileIn,
} from "./WorkspaceEdit.ts"
import type { PathKinds, WorkspaceEdit } from "./WorkspaceEdit.ts"
import type { WakingProcess } from "./ProcessWakes.ts"
import type { WorkspaceSave, WorkspaceSaveStore } from "./WorkspaceSave.ts"
import type {
	WorkspaceStorageConfig,
	WorkspaceStorageRepoPort,
	WorkspaceStorageScope,
	PreparedSession,
	WorkspaceStorageTarget,
} from "./WorkspaceStorageProxy.ts"
import {
	ARTIFACT_TOOL,
	CHANNEL_MESSAGE_TOOL,
	CONNECTION_REQUEST_TOOL,
	BASH_BACKGROUND_SECONDS,
	BASH_SECONDS,
	BASH_TOOL,
	COPY_FILE_TOOL,
	DIFF_TOOL,
	HISTORY_TOOL,
	RESTORE_TOOL,
	WORKSPACE_TOOL_OPTIONS,
	asLiteral,
	filePathRefusal,
	inHostFolder,
	grepPatternRefusal,
	boundWorkspaceResult,
	commandThenMemory,
	oversizedWorkspaceText,
	savedWorkspaceResult,
	decodeBashToolArguments,
	decodeCopyFileArguments,
	workspaceOutputLimits,
} from "./WorkspaceTools.ts"
import { answered, failed } from "./ToolText.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "./WorkspaceTools.ts"
import type { ToolResultFile } from "@checkfu/pi/workspace"
import { callSignal, machineTime, noteMachineTime, withCallSignal } from "./CallSignal.ts"
import { withObjectLogs } from "../ObjectLogs.ts"

const DISCARDED = "discarded"
const NEWEST_TURN = "newest-turn"
/** The session's first turn, kept only when it is not turn 1. */
const FIRST_TURN = "first-turn"
const LOCAL_WRITES = "local-writes"
const LOCAL_SAVE = "local-save"

const initializeWorkspace = async (fs: Workspace["fs"]): Promise<void> => {
	await fs.stat(WORKING_DIRECTORY).catch(async (error: unknown) => {
		if (!Predicate.hasProperty(error, "code") || error.code !== "ENOENT") {
			throw error
		}
		await fs.mkdir(WORKING_DIRECTORY, { recursive: true })
	})
}

/** A store's ID as a call's last argument, which is left out when it is not known. */
const given = (storeId: string | undefined): readonly [string?] =>
	storeId === undefined ? [] : [storeId]

const isScriptOutputPath = (path: string): boolean =>
	path.startsWith(`${SCRIPT_OUTPUT.directory}/`) && !path.split("/").includes("..")
const LAST_COMMAND_TURN = "last-command-turn"
/** The outputs a machine held when it was put to sleep, kept until one starts. */
const SLEEPING_OUTPUTS = "sleeping-outputs"
const ENVIRONMENT_CONFIG = "environment-config"
const MACHINE_CREDENTIALS = "machine-credentials"
const GIT_IDENTITY = "git-identity"
const readGitIdentity = Schema.decodeUnknownOption(AgentGitIdentity)
const STORAGE_SCOPE = "storage-scope"
const SLEEP = "sleep"
const AWAKE_MACHINE = "awake-machine"
/** What removing a machine and reporting its time need, kept until both are done. */
const MACHINE_KEYS = [DISCARDED, MACHINE, ENVIRONMENT_CONFIG, AWAKE_MACHINE, ...MACHINE_USE_KEYS]
/** How long a prewarmed machine that no work uses stays up. */
const UNUSED_PREWARM_MS = 30_000
/** How soon a machine that was busy at its check is looked at again. */
const RECHECK_MS = 60_000
/** How many sleeps in a row wait for a failing save of the memory folders before one goes on without it. */
const MEMORY_SAVE_ATTEMPTS = 3
/** How many sleeps in a row could not save the memory folders. */
const FAILED_MEMORY_SAVES = "memory-save-failures"
const FINISH_SAVE = "finish-save"
const CHECK_WAKES = "check-wakes"
const REPORT_MACHINE_USES = "report-machine-uses"
/** How often a machine is asked whether a process the session waits for has ended. */
const WAKE_CHECK_MS = 15_000
/** The processes whose end the session asked to be told of. */
const WAKING = "waking-processes"
const WORKSPACE_SAVE = "workspace-save"
const MEMORY_ROOT = "/mnt/memory"
const TOKEN_PREFIX = "token:"
const tokenKey = (resourceId: string) => `${TOKEN_PREFIX}${resourceId}`
const repoTokenAad = (sessionId: string, resourceId: string) =>
	`repo_token:${sessionId}:${resourceId}`
const REPOSITORIES = "repositories"
/** The folders the self-hosted runner gives sessions, as of the latest turn. */
const HOST_FOLDERS = "host-folders"
const sameMounts = Schema.toEquivalence(RunnerMounts)

const TURN_ENDED = "This turn has ended; the workspace no longer accepts its calls."
const WORKSPACE_DISCARDED = "The session has ended and its workspace was discarded."
const INTERRUPTED: WorkspacePreparation = { ok: false, interrupted: true }

export interface WorkspaceKvStore {
	readonly get: <A>(key: string) => A | undefined
	readonly put: (key: string, value: unknown) => void
	readonly delete: (key: string) => boolean | void
}

export interface WorkspaceTokenKvStore {
	readonly get: <A>(key: string) => A | undefined
	readonly put: (key: string, value: unknown) => void
	readonly list: <A = unknown>(options?: {
		readonly prefix?: string
	}) => Iterable<readonly [string, A]>
}

const rewrapWorkspaceRepositoryTokens = (
	kv: WorkspaceTokenKvStore,
	sessionId: string,
	cipher: CustodyCipherService,
	direction: CustodyRewrapDirection,
): CustodyRewrapResult => {
	if (kv.get(DISCARDED) === true) {
		return { updated: 0, skipped: 0, locked: 0 }
	}
	let updated = 0
	let skipped = 0
	let lockedCount = 0
	for (const [key, value] of kv.list<unknown>({ prefix: TOKEN_PREFIX })) {
		if (typeof value !== "string") {
			continue
		}
		const resourceId = key.slice(TOKEN_PREFIX.length)
		const next = rewrapCustodyValue(cipher, value, repoTokenAad(sessionId, resourceId), direction)
		if (next.status === "updated") {
			kv.put(key, next.value)
			updated += 1
		} else if (next.status === "locked") {
			lockedCount += 1
		} else {
			skipped += 1
		}
	}
	return { updated, skipped, locked: lockedCount }
}

export const rewrapPlaintextRepositoryTokens = (
	kv: WorkspaceTokenKvStore,
	sessionId: string,
	cipher: CustodyCipherService,
): CustodyRewrapResult =>
	canSealCustody(cipher)
		? rewrapWorkspaceRepositoryTokens(kv, sessionId, cipher, "seal")
		: { updated: 0, skipped: 0, locked: 0 }

// A dependency archive is stored in parts of this size, one held in memory at a time.
const DEP_CACHE_PART_BYTES = 8 * 1024 * 1024

/**
 * Binds the workspace's storage proxy to the session's own lineage and ref, once: asks where the
 * session commits, initializes that lineage, and stores the scope unless the workspace was discarded
 * meanwhile. Returns whether a scope is bound.
 */
const RECORDED_COMMIT = "workspace-recorded-commit"

export const bindWorkspaceStorage = async (input: {
	readonly kv: Pick<WorkspaceKvStore, "get" | "put">
	readonly target: () => Promise<typeof WorkspaceStorageTarget.Type>
	readonly initLineage: (tenantId: string, lineageId: string) => Promise<void>
}): Promise<boolean> => {
	if (input.kv.get(DISCARDED) === true) {
		return false
	}
	if (input.kv.get(STORAGE_SCOPE) !== undefined) {
		return true
	}
	const target = await input.target()
	await input.initLineage(target.tenantId, target.lineageId)
	if (input.kv.get(DISCARDED) === true) {
		return false
	}
	input.kv.put(STORAGE_SCOPE, {
		tenantId: target.tenantId,
		lineageId: target.lineageId,
		refName: target.refName,
	} satisfies WorkspaceStorageConfig)
	// A fork's ref already holds the commit its parent had saved; its machine starts from there.
	if (target.headCommitId !== null) {
		input.kv.put(AGENT_COMMIT, target.headCommitId)
	}
	return true
}

/**
 * A session's first turn starts from the repositories its machine cloned. Saving that state and
 * recording it as the commit before that turn keeps the clone out of its run's diff, which then holds
 * only what the agent changed. Later turns have the saves of the turns before them.
 */
export const saveCloneBaseline = async (input: {
	readonly turn: number
	readonly firstTurn: number
	readonly repositories: number
	readonly recorded: boolean
	readonly checkpoint: () => Promise<void>
	readonly record: (turn: number) => Promise<void>
}): Promise<void> => {
	if (input.turn !== input.firstTurn || input.repositories === 0 || input.recorded) {
		return
	}
	await input.checkpoint()
	await input.record(input.turn - 1)
}

export const resolveWorkspaceStorageScope = (
	kv: Pick<WorkspaceKvStore, "get">,
	sessionId: string,
): WorkspaceStorageScope | null => {
	const configured = kv.get<WorkspaceStorageConfig>(STORAGE_SCOPE)
	if (
		configured === undefined ||
		configured.tenantId === "" ||
		configured.lineageId === "" ||
		configured.refName === ""
	) {
		return null
	}
	return {
		tenantId: configured.tenantId,
		sessionId,
		lineageId: configured.lineageId,
		refName: configured.refName,
	}
}

type WorkspaceFenceResult = { readonly kind: "tool"; readonly value: WorkspaceToolResult }

const newProcessId = () => `p${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer)
				resolve()
			},
			{ once: true },
		)
	})

const isMachinePath = (path: string, roots: ReadonlyArray<string>): boolean =>
	roots.some((root) => path === root || path.startsWith(`${root}/`))

interface Files {
	readonly fs: Workspace["fs"]
	/** What is at a path, a symbolic link named as one even inside the machine. */
	readonly lstat: PathKinds["lstat"]
	readonly tools: ReturnType<typeof createPiTools>
	readonly outputs: ReturnType<typeof makeSessionOutputs>
	readonly capture: (root: string, signal: AbortSignal) => OutputFiles
}

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error)

export interface SessionWorkspaceShape {
	readonly fetch: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HttpServerRequest.HttpServerRequest
	>
	readonly enter: (token: TurnToken) => Effect.Effect<boolean>
	readonly interrupt: (token: TurnToken) => Effect.Effect<void>
	readonly checkpoint: (token: TurnToken) => Effect.Effect<void>
	readonly verify: (token: TurnToken, step: RunVerifyStep) => Effect.Effect<RunVerification>
	/** Changes a file of the workspace under the turn's fence and saves it as a commit; a refusal says why. */
	/** Lists, starts, reads or stops the machine's background processes for a caller of the API. */
	readonly process: (token: TurnToken, call: ProcessCall) => Effect.Effect<ProcessAnswer>
	readonly editFile: (token: TurnToken, edit: WorkspaceEdit) => Effect.Effect<string | undefined>
	readonly runTool: (
		call: WorkspaceToolCall,
		token: TurnToken,
		taskId: number,
	) => Effect.Effect<WorkspaceToolResult>
	readonly stopTask: (token: TurnToken, taskId: WorkspaceTaskId) => Effect.Effect<void>
	readonly restore: (commitId: string, turn: number) => Effect.Effect<WorkspaceRestore>
	readonly listOutputs: (turn: number) => Effect.Effect<OutputsListing | null>
	readonly readOutputs: (
		turn: number,
		files: ReadonlyArray<OutputRead>,
	) => Effect.Effect<ReadonlyArray<OutputBytes> | null>
	readonly writeScriptOutput: (
		path: string,
		content: string | Uint8Array,
		token: TurnToken,
		taskId: WorkspaceTaskId,
	) => Effect.Effect<string | undefined>
	readonly saveToolResultFiles: (
		files: ReadonlyArray<ToolResultFile>,
		token: TurnToken,
		taskId: number,
	) => Effect.Effect<boolean>
	readonly prewarm: (
		token: TurnToken,
		when: "on_tool_call" | "at_turn_start",
	) => Effect.Effect<void>
	/** What the machine is doing, read without waking it or counting as work in it. */
	readonly machineStatus: (sessionId: string) => Effect.Effect<MachineStatus>
	readonly environmentBuild: (
		id: string,
		config: EnvironmentConfig,
		action: "read" | "rebuild",
	) => Effect.Effect<EnvironmentBuild>
	readonly prepare: (
		token: TurnToken,
		repositories: ReadonlyArray<RepositoryMount>,
		config: EnvironmentConfig | null,
		environmentId: string,
		gitIdentity?: AgentGitIdentity,
		hostFolders?: RunnerMounts,
		session?: PreparedSession,
	) => Effect.Effect<WorkspacePreparation>
	readonly storeRepositoryToken: (
		resourceId: string,
		token: string,
		replace: boolean,
	) => Effect.Effect<void>
	readonly configureStorage: (scope: WorkspaceStorageConfig) => Effect.Effect<void>
	readonly rewrapRepositoryTokens: (
		direction: CustodyRewrapDirection,
	) => Effect.Effect<CustodyHolderSweep>
	readonly discard: (sessionId: string) => Effect.Effect<void>
}

export class SessionWorkspace extends Cloudflare.DurableObject<
	SessionWorkspace,
	SessionWorkspaceShape
>()("SessionWorkspace") {}

const bodyCall = <A>(run: () => Promise<A>) =>
	Effect.tryPromise({
		try: run,
		catch: (cause) => new SelfHostedWorkFailed({ message: String(cause) }),
	})

export const SessionWorkspaceLive = SessionWorkspace.make(
	Effect.map(
		Effect.gen(function* () {
			const state = yield* Cloudflare.DurableObjectState
			const cloud = yield* Sandboxes
			const selfHosted = yield* Effect.serviceOption(SelfHostedSandboxes)
			const idleAfter = yield* Effect.orDie(machineIdle)
			const agentSaves = yield* Effect.orDie(workspaceAgentSaves)
			const baseUrl = yield* githubBaseUrl
			const apiBaseUrl = yield* githubApiBaseUrl
			const api = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
			const repoLineages = yield* RepoLineageDO.from(Cloudflare.Worker.ref(RepoWorker))
			const artifactBucket = yield* Cloudflare.R2.ReadWriteBucket(
				yield* Effect.orDie(ArtifactBucket),
			)
			const connections = yield* Connection
			const cipher = yield* CustodyCipher
			const where = yield* Effect.orDie(placement)
			const services = yield* Effect.context<never>()
			return {
				state,
				cloud,
				selfHosted,
				idleAfter,
				agentSaves,
				baseUrl,
				apiBaseUrl,
				api,
				repoLineages,
				artifactBucket,
				connections,
				cipher,
				where,
				services,
			}
		}),
		({
			state,
			cloud,
			selfHosted,
			idleAfter,
			agentSaves,
			baseUrl,
			apiBaseUrl,
			api,
			repoLineages,
			artifactBucket,
			connections,
			cipher,
			where,
			services,
		}) =>
			Effect.gen(function* () {
				const { storage } = state.raw
				const tokens = yield* repositoryTokenGate(
					(id) => storage.kv.get(tokenKey(id)) !== undefined,
				)
				const context = yield* Effect.context<never>()
				const fork = Effect.runForkWith(context)
				const runPromise = Effect.runPromiseWith(context)
				const sessionId = state.raw.id.name
				if (sessionId === undefined) {
					return yield* Effect.die(
						new Error("SessionWorkspace must be addressed by its session id."),
					)
				}
				const call = Effect.runPromiseWith(services)
				const memory = makeSessionMemory({
					mounts: () => call(api.memoryMounts(sessionId)),
					list: (name) => call(api.memoryList(sessionId, name)),
					stat: (name, path) => call(api.memoryStat(sessionId, name, path)),
					read: (name, path) => call(api.memoryRead(sessionId, name, path)),
					readRange: (name, path, range) => call(api.memoryReadRange(sessionId, name, path, range)),
					write: (name, path, content, exclusive, storeId) =>
						call(api.memoryWrite(sessionId, name, path, content, exclusive, ...given(storeId))),
					replace: (name, path, content, expected, storeId) =>
						call(api.memoryReplace(sessionId, name, path, content, expected, ...given(storeId))),
					remove: (name, path, expected, storeId) =>
						call(api.memoryRemove(sessionId, name, path, expected, ...given(storeId))),
				})
				const artifacts: SessionArtifacts = {
					mounts: () => call(api.artifactMounts(sessionId), { signal: callSignal() }),
					files: (mountPath, path) =>
						call(api.artifactFiles(sessionId, mountPath, path), { signal: callSignal() }),
					read: (mountPath, path, offset, length) =>
						call(api.artifactRead(sessionId, mountPath, path, offset, length), {
							signal: callSignal(),
						}),
				}
				const preparedEnvironment = () => storage.kv.get<WorkspaceEnvironment>(ENVIRONMENT_CONFIG)
				const environmentConfig = () => preparedEnvironment()?.config ?? null
				const hostMounts = () => storage.kv.get<RunnerMounts>(HOST_FOLDERS) ?? []
				const hostFolders = () => hostMounts().map(({ name }) => hostFolderPath(name))
				const allowedHosts = (): ReadonlyArray<string> | null =>
					pinnedAllowedHosts(preparedEnvironment())
				const machines = Effect.suspend(() => {
					const pinned = preparedEnvironment()
					if (pinned?.config?.type !== "self_hosted") {
						return Effect.succeed(cloud)
					}
					if (pinned.environment_id === undefined || Option.isNone(selfHosted)) {
						return Effect.fail(
							new SandboxError({ message: "This host cannot run the self-hosted environment." }),
						)
					}
					return selfHosted.value(
						pinned.environment_id,
						{
							store: (bytes) =>
								bodyCall(() => call(api.storeWorkBody(bytes, pinned.environment_id))),
							take: (fileId) => bodyCall(() => call(api.takeWorkBody(fileId))),
							drop: (fileId) => bodyCall(() => call(api.dropWorkBody(fileId))),
						},
						allowedHosts,
					)
				})
				const machineSize = () => machineSizeOf(environmentConfig()?.machine, idleAfter)
				const sandboxes: Sandboxes["Service"] = {
					open: (key) =>
						Effect.gen(function* () {
							storage.kv.delete(SLEEPING_OUTPUTS)
							const chosen = yield* machines
							const pinned = preparedEnvironment()
							const plan = machineSetupOf(pinned?.config)
							const boot =
								pinned?.config?.type === "cloud" && hasSetup(plan)
									? yield* Effect.promise(() =>
											layerSnapshot(layers, pinned.environment_id, plan).catch(() => undefined),
										)
									: undefined
							const opened = yield* chosen.open(key, machineSize(), boot)
							const { failedSnapshot } = opened
							if (
								failedSnapshot !== undefined &&
								pinned?.config?.type === "cloud" &&
								hasSetup(plan)
							) {
								yield* Effect.logWarning(
									"Environment snapshot did not start",
									pinned.environment_id,
								)
								yield* Effect.promise(() =>
									forgetLayerSnapshot(layers, pinned.environment_id, plan, failedSnapshot).catch(
										() => undefined,
									),
								)
							}
							return opened
						}),
					remove: (key) => Effect.flatMap(machines, (chosen) => chosen.remove(key)),
					gone: (key, incarnation) =>
						Effect.flatMap(
							machines,
							(chosen) => chosen.gone?.(key, incarnation) ?? Effect.succeed(false),
						),
				}
				const machineCredentials = (): ReadonlyArray<MachineCredentialBinding> =>
					storage.kv.get<ReadonlyArray<MachineCredentialBinding>>(MACHINE_CREDENTIALS) ?? []
				const refreshMachineCredentials = async (
					signal: AbortSignal,
				): Promise<ReadonlyArray<MachineCredentialBinding> | null> => {
					const bound = await call(api.machineCredentials(sessionId), { signal }).catch(
						(error: unknown) => {
							void runPromise(Effect.logWarning("Machine credentials not read", sessionId, error))
							return undefined
						},
					)
					if (bound === undefined || signal.aborted) {
						return null
					}
					storage.kv.put(MACHINE_CREDENTIALS, bound)
					return bound
				}
				const withoutMachineCredentials = (): ReadonlyArray<MachineCredentialBinding> => {
					if (machineCredentials().length > 0) {
						storage.kv.put(MACHINE_CREDENTIALS, [])
					}
					return []
				}
				const vaultConnection = placedStub(connections, where)
				let cachedLocalWrites: boolean | undefined
				const hasVfsTable = (): boolean =>
					storage.sql
						.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vfs_nodes' LIMIT 1")
						.toArray().length > 0
				const hasLocalWrites = (): boolean => {
					if (cachedLocalWrites !== undefined) {
						return cachedLocalWrites
					}
					const persisted = storage.kv.get<boolean>(LOCAL_WRITES)
					if (persisted !== undefined) {
						cachedLocalWrites = persisted
						return persisted
					}
					const legacy = hasVfsTable()
					cachedLocalWrites = legacy
					return legacy
				}
				const open = async () => {
					const persistedLocalWrites = storage.kv.get<boolean>(LOCAL_WRITES)
					if (persistedLocalWrites === undefined) {
						const legacy = hasVfsTable()
						storage.kv.put(LOCAL_WRITES, legacy)
						cachedLocalWrites = legacy
					} else {
						cachedLocalWrites = persistedLocalWrites
					}
					const [{ Workspace, PASSTHROUGH_WALK_LIMIT }, { createPiTools }, { makeMemoryMount }] =
						await Promise.all([
							import("@cloudflare/computer"),
							import("@cloudflare/computer/tools/pi-ai"),
							import("./MemoryMount.ts"),
						])
					const mounts = (walkLimit: number) => ({
						[MEMORY_ROOT]: makeMemoryMount(memory, walkLimit),
						[SKILL_MOUNT_ROOT]: makeArtifactMount(SKILL_MOUNT_ROOT, artifacts, walkLimit),
						[ARTIFACT_MOUNT_ROOT]: makeArtifactMount(ARTIFACT_MOUNT_ROOT, artifacts, walkLimit),
						[FILE_MOUNT_ROOT]: makeFilesMount(FILE_MOUNT_ROOT, artifacts, walkLimit),
					})
					const local = new Workspace({ storage, mounts: mounts(PASSTHROUGH_WALK_LIMIT) })
					const { fs } = local
					let overMachine: Files | undefined
					const makeSharedFiles = (): Files => {
						const roots = [WORKING_DIRECTORY, SESSION_OUTPUTS_PATH, ...hostFolders()]
						const over = new Workspace({
							storage,
							mounts: {
								...mounts(PASSTHROUGH_WALK_LIMIT),
								...Object.fromEntries(
									roots.map((root) => [root, makeSandboxMount(root, machine.inMachine)]),
								),
							},
						})
						return {
							capture: (root, signal) =>
								makeSandboxOutputFiles(root, (operation) => machine.inMachine(operation, signal)),
							fs: over.fs,
							lstat: (path) =>
								isMachinePath(path, roots)
									? lstatInSandbox(machine.inMachine, path)
									: over.fs.lstat(path),
							tools: createPiTools({
								...WORKSPACE_TOOL_OPTIONS,
								workspace: {
									fs: withMachineGrep(over.fs, roots, machine.inMachine),
								},
							}),
							outputs: makeSessionOutputs(
								makeSandboxOutputFiles(SESSION_OUTPUTS_PATH, (call) =>
									machine.inMachine(call, undefined, { internal: true }),
								),
							),
						}
					}
					return {
						fs,
						local: {
							fs,
							lstat: (path: string) => fs.lstat(path),
							tools: createPiTools({ ...WORKSPACE_TOOL_OPTIONS, workspace: { fs } }),
							outputs: makeSessionOutputs(makeStoredOutputFiles(local)),
							capture: (root: string) => makeStoredOutputFiles(local, root),
						},
						shared: (): Files => (overMachine ??= makeSharedFiles()),
					}
				}
				let opened: ReturnType<typeof open> | undefined
				const workspace = (): ReturnType<typeof open> => {
					opened ??= open().catch((error: unknown) => {
						opened = undefined
						throw error
					})
					return opened
				}
				let savedDisk: WorkspaceCheckpointStore | undefined
				const disk = (): WorkspaceCheckpointStore =>
					(savedDisk ??= makeRepoWorkspaceDisk(wrapDurableObjectSql(storage), {
						lineageId: sessionId,
					}))
				const stored = new Set<Promise<unknown>>()
				const onStored = async <A>(work: () => Promise<A>): Promise<A> => {
					const done = work()
					stored.add(done)
					try {
						return await done
					} finally {
						stored.delete(done)
					}
				}
				const mounted = (): ReadonlyArray<RepositoryMount> =>
					storage.kv.get<ReadonlyArray<RepositoryMount>>(REPOSITORIES) ?? []
				let tokensRewrapped = false
				const ensureTokensRewrapped = (): void => {
					if (tokensRewrapped || !canSealCustody(cipher)) {
						return
					}
					storage.transactionSync(() => {
						rewrapPlaintextRepositoryTokens(storage.kv, sessionId, cipher)
					})
					tokensRewrapped = true
				}
				const hasRepoToken = (id: string): boolean => {
					ensureTokensRewrapped()
					return storage.kv.get(tokenKey(id)) !== undefined
				}
				const layers = layerStoreOf({
					read: (key) =>
						runObject(
							Effect.flatMap(artifactBucket.get(key), (object) =>
								object === null ? Effect.succeed(null) : object.bytes(),
							),
						),
					write: (key, bytes) => runObject(Effect.asVoid(artifactBucket.put(key, bytes))),
					remove: (key) => runObject(artifactBucket.delete(key)),
					head: (key) => runObject(artifactBucket.head(key)),
					writeIf: (key, body, etag) =>
						runObject(
							artifactBucket
								.put(key, body, {
									onlyIf: etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: etag },
								})
								.pipe(
									Effect.map((written) => written?.etag ?? null),
									Effect.tapCause((cause) =>
										Effect.logWarning("Environment layer repair claim not written", cause),
									),
								),
						),
				})
				const prepareSnapshot = async (
					environmentId: string,
					plan: MachineSetupPlan,
					built: Extract<LayerBuildOutcome, { ok: true }>,
				) => {
					const key = `layer-template-${crypto.randomUUID()}`
					try {
						const template = await runObject(cloud.open(key, undefined, { type: "template" }))
						const saved = await saveLayerSnapshot(template, layers, environmentId, plan, built)
						if (saved !== undefined) {
							await runPromise(Effect.logInfo("Environment snapshot ready " + environmentId))
						}
					} finally {
						await runObject(cloud.remove(key))
					}
				}
				/** When the running rebuild started. */
				let rebuilding: string | undefined
				const buildLayerFor =
					(
						environmentId: string,
						env: Readonly<Record<string, string>>,
						signal: AbortSignal | undefined,
						rebuild = false,
					) =>
					(plan: MachineSetupPlan) =>
						trackLayerBuild(layers, environmentId, plan, env, async () => {
							const key = layerBuildKey(sessionId)
							const builder = await runObject(cloud.open(key))
							try {
								const built = await buildLayer(builder, plan, {
									environmentId,
									store: layers,
									rebuild,
									now: Date.now,
									env,
									...(signal === undefined ? {} : { signal }),
								})
								if (built?.ok === true) {
									state.raw.waitUntil(
										prepareSnapshot(environmentId, plan, built).catch(() =>
											runPromise(
												Effect.logWarning("Environment snapshot unavailable", environmentId),
											),
										),
									)
									fork(
										Effect.logInfo("Environment layer built").pipe(
											Effect.annotateLogs({
												environment_id: environmentId,
												...built.manifest,
											}),
										),
									)
								}
								return built
							} finally {
								await runObject(cloud.remove(key)).catch((error: unknown) => {
									void runPromise(
										Effect.logWarning("Layer build machine not removed", sessionId, error),
									)
								})
							}
						})
				const provisionMachine = async (
					sandbox: Sandbox,
					plan: MachineSetupPlan,
					{
						env,
						signal,
					}: { readonly env: Readonly<Record<string, string>>; readonly signal?: AbortSignal },
				): Promise<SetupOutcome | undefined> => {
					const pinned = preparedEnvironment()
					if (pinned?.config?.type !== "cloud") {
						return runPromise(
							runSetup(sandbox, plan, {
								now: Date.now,
								env,
								...(signal === undefined ? {} : { signal }),
							}),
						)
					}
					try {
						const outcome = await provisionFromLayer(
							sandbox,
							plan,
							{
								environmentId: pinned.environment_id,
								store: layers,
								build: buildLayerFor(pinned.environment_id, env, signal),
								now: Date.now,
							},
							signal,
						)
						if (outcome?.ok === true) {
							fork(
								Effect.logInfo(
									sandbox.restoredLayer === undefined
										? "Machine set up from environment layer"
										: "Machine set up from environment layer snapshot",
								).pipe(Effect.annotateLogs({ seconds: outcome.seconds })),
							)
						}
						return outcome
					} catch (error) {
						if (signal?.aborted === true) {
							return undefined
						}
						return { ok: false, step: "start", tail: messageOf(error) }
					}
				}
				const placeholderOf = machinePlaceholders()
				const sandboxEnvironment = () => ({
					...environmentConfig()?.env,
					...repositoryEnvironment(
						mounted(),
						hasRepoToken,
						machineEnvironment(machineCredentials(), placeholderOf),
					),
				})
				const agentScope = () => resolveWorkspaceStorageScope(storage.kv, sessionId)
				const localFiles: StoredFiles = {
					readdir: async (path) => (await workspace()).fs.readdir(path),
					lstat: async (path) => (await workspace()).fs.lstat(path),
					readlink: async (path) => (await workspace()).fs.readlink(path),
					readFile: async (path) => (await workspace()).fs.readFile(path),
				}
				const localIsAhead = () =>
					localAhead(storage.kv.get<LocalSave>(LOCAL_SAVE), storage.kv.get<string>(AGENT_COMMIT))
				// While a restore or merge replaces the files, a file tool waits its turn in the machine, so
				// that what it writes lands on the new files.
				let replacingFiles = false
				// A start is counted before the next one is admitted, whether an answer or a script asked for several at once.
				let lastSubagentStart: Promise<unknown> = Promise.resolve()
				const filesInMachine = () =>
					replacingFiles ||
					machine.engaged() ||
					!localIsWorkspace(
						storage.kv.get<LocalSave>(LOCAL_SAVE),
						storage.kv.get<string>(AGENT_COMMIT),
					)
				const machine = makeWorkspaceMachine({
					sandboxes,
					key: sessionId,
					workspaceAgent: () => {
						const scope = agentScope()
						return scope === null
							? undefined
							: {
									client: (sandbox) => makeWorkspaceAgentClient(sandboxAgentTransport(sandbox)),
									refName: scope.refName,
									depCache: {},
									// A self-hosted runner reaches the storage proxy through its relay, and its image
									// may run no agent.
									mayBeAbsent: environmentConfig()?.type === "self_hosted",
								}
					},
					localAhead: localIsAhead,
					store: {
						get: (key) => storage.kv.get(key),
						put: (key, value) => storage.kv.put(key, value),
						delete: (key) => {
							storage.kv.delete(key)
						},
					},
					disk: {
						headCommitId: () => disk().headCommitId(),
						read: () => disk().read(),
						replace: async (archive) => {
							if (storage.kv.get(DISCARDED) === true) {
								throw new Error(WORKSPACE_DISCARDED)
							}
							return disk().replace(archive)
						},
					},
					directory: WORKING_DIRECTORY,
					extraDirectories: [SESSION_OUTPUTS_PATH],
					stored: localFiles,
					settled: async () => {
						await Promise.allSettled(stored)
					},
					touched: () => {
						const now = Date.now()
						storage.kv.put(AWAKE_MACHINE, {
							reportedTo: now,
							processes: "none",
							work: [],
							...awakeMachine(),
							workedAt: now,
						} satisfies AwakeMachine)
						fork(checkLater)
					},
					processes: (ran) => {
						const awake = awakeMachine()
						if (awake === undefined) {
							return
						}
						const now = Date.now()
						const running = ran.some((process) => process.running)
						storage.kv.put(AWAKE_MACHINE, {
							...awake,
							reportedTo: now,
							processes: running ? "running" : "none",
							work: [],
						} satisfies AwakeMachine)
						// The agent can write the files that say when a process started, so they do not
						// shorten the time between two looks that both saw one running.
						const times =
							running && awake.processes === "running" ? [{ from: awake.reportedTo, to: now }] : ran
						for (const { from, to } of unreportedStretches(times, awake, now)) {
							machineUses.add({
								reason: "background_process",
								turn: preparedEnvironment()?.turn ?? 1,
								machine: { started_at: new Date(from).toISOString(), duration_ms: to - from },
							})
						}
					},
					stopping: async (inMachine) => {
						const listing = await makeSessionOutputs(
							makeSandboxOutputFiles(SESSION_OUTPUTS_PATH, inMachine),
						)
							.list()
							.catch(() => undefined)
						if (listing?.ok === true) {
							storage.kv.put(SLEEPING_OUTPUTS, listing)
						} else {
							storage.kv.delete(SLEEPING_OUTPUTS)
						}
					},
					serviceConfig: environmentConfig,
					setup: () => machineSetupOf(environmentConfig()),
					provision: provisionMachine,
					ran: (startedAt, ms) => {
						noteMachineTime(startedAt, ms)
						const awake = awakeMachine()
						if (awake !== undefined && ms >= COUNTED_WORK_MS) {
							storage.kv.put(AWAKE_MACHINE, {
								...awake,
								work: [...awake.work, { from: startedAt, to: startedAt + ms }],
							} satisfies AwakeMachine)
						}
					},
					startPaused: () => call(api.newWorkPaused(sessionId)),
					environment: sandboxEnvironment,
					gitIdentity: () => Option.getOrUndefined(readGitIdentity(storage.kv.get(GIT_IDENTITY))),
					onEvent: ({ level, event, fields }) => {
						const log =
							level === "error"
								? Effect.logError
								: level === "warning"
									? Effect.logWarning
									: Effect.logInfo
						fork(log(event).pipe(Effect.annotateLogs(fields)))
					},
				})
				const egress = createMachineEgress({
					allowedHosts,
					fetch: enforceRepositoryAccess({
						repositories: mounted,
						hasToken: hasRepoToken,
						fetch: withMachineCredentials({
							bindings: machineCredentials,
							reserved: ownTokenRepository(mounted, hasRepoToken),
							viaVault: async (binding, request) => {
								const access = await call(
									api.credentialAccess(binding.vault_id, binding.credential_id),
								).catch(() => "unknown" as const)
								if (access !== "held") {
									return new Response(
										`The credential ${binding.credential_id} can't be used right now: ${access === "ended" ? "it or its vault was archived or deleted" : access === "empty" ? "it holds no token" : "its state could not be read"}.`,
										{ status: 403 },
									)
								}
								return runPromise(
									vaultConnection(binding.vault_id)
										.fetch(HttpServerRequest.fromWeb(request))
										.pipe(
											Effect.map((response) =>
												vaultCredentialAnswer(binding, request, HttpServerResponse.toWeb(response)),
											),
											Effect.orDie,
										),
								)
							},
							fetch: withRepositoryCredentials({
								repositories: mounted,
								token: (resourceId) => {
									ensureTokensRewrapped()
									const stored = storage.kv.get<string>(tokenKey(resourceId))
									if (stored === undefined) {
										return undefined
									}
									const opened = cipher.open(stored, repoTokenAad(sessionId, resourceId))
									return opened.ok ? opened.value : { locked: true }
								},
								baseUrl,
								apiBaseUrl,
								fetch: (request) => fetch(request),
							}),
						}),
					}),
				})
				const runtime = yield* RuntimeContext
				const repoStubs = placedStub(repoLineages, where)
				const runObject = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Promise<A> =>
					runPromise(effect.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie))
				const readStoredObject = (key: string) =>
					runObject(
						Effect.map(artifactBucket.get(key), (obj) =>
							obj === null
								? null
								: { size: obj.size, body: obj.readable ?? Stream.toReadableStream(obj.body) },
						),
					)
				const resolveStorageRepo = (lineageId: string): WorkspaceStorageRepoPort => {
					const stub = repoStubs(lineageId)
					return {
						getRef: (refName) => runObject(stub.getRef(refName)),
						getCommit: (commitId) => runObject(stub.getCommit(commitId)),
						readTree: (treeId) =>
							stub
								.readTree(treeId)
								.pipe(Stream.provideService(RuntimeContext, runtime), Stream.orDie),
						openBlob: async (refName, sha256) => {
							const blob = await runObject(stub.getRefBlob(refName, sha256))
							const body =
								blob === null ? undefined : (blob.bytes ?? (await readStoredObject(blob.key))?.body)
							return blob === null || body === undefined ? null : { size: blob.size, body }
						},
						uploadBlob: (refName, sha256, size, body) =>
							runObject(stub.uploadBlob(refName, sha256, size, body)),
						unsentBlobs: (refName, shas) => runObject(stub.unsentBlobs(refName, shas)),
						commitChanges: (input, changes) => runObject(stub.commitChanges(input, changes)),
					}
				}
				const storageProxy = makeWorkspaceStorageProxy({
					resolveScope: () => resolveWorkspaceStorageScope(storage.kv, sessionId),
					resolveRepo: resolveStorageRepo,
					depCache: {
						get: readStoredObject,
						putSession: (key, body, maxBytes) =>
							storeInParts({
								body,
								partBytes: DEP_CACHE_PART_BYTES,
								maxBytes,
								put: (bytes) => runObject(artifactBucket.put(key, bytes).pipe(Effect.asVoid)),
								begin: async () => {
									const upload = await runObject(artifactBucket.createMultipartUpload(key))
									return {
										uploadPart: (partNumber, bytes) =>
											runObject(upload.uploadPart(partNumber, bytes)),
										complete: (parts) => runObject(upload.complete([...parts]).pipe(Effect.asVoid)),
										abort: () => runObject(upload.abort()),
									}
								},
							}),
					},
				})
				// With saving through the workspace agent turned off, the workspace saves archives.
				const bindStorage = (known?: typeof WorkspaceStorageTarget.Type): Promise<boolean> =>
					agentSaves
						? bindWorkspaceStorage({
								kv: storage.kv,
								target: () =>
									known === undefined
										? call(api.workspaceStorage(sessionId))
										: Promise.resolve(known),
								initLineage: (tenantId, lineageId) =>
									runObject(Effect.asVoid(repoStubs(lineageId).init(tenantId, lineageId))),
							})
						: Promise.resolve(false)
				// The commit that saved the workspace by a turn's end is the session's state at that turn.
				const noteLocalWrite = (): void => {
					if (!filesInMachine()) {
						storage.kv.put(LOCAL_SAVE, afterLocalWrite(storage.kv.get<LocalSave>(LOCAL_SAVE)))
					}
				}
				// Files written before a machine starts are saved as the turn's commit, as a machine's are.
				const saveLocalFiles = async (turn: number, message?: string): Promise<void> => {
					if (machine.engaged() || !localIsAhead() || !(await bindStorage()) || !localIsAhead()) {
						return
					}
					const scope = agentScope()
					if (scope === null) {
						return
					}
					const repo = repoStubs(scope.lineageId)
					await checkpointLocalWorkspace(
						{
							sessionId,
							files: localFiles,
							roots: [WORKING_DIRECTORY, SESSION_OUTPUTS_PATH],
							repo: {
								unsentBlobs: (refName, shas) => runObject(repo.unsentBlobs(refName, shas)),
								uploadBlob: (refName, sha256, size, body) =>
									runObject(Effect.asVoid(repo.uploadBlob(refName, sha256, size, body))),
								commitChanges: (input, changes) => runObject(repo.commitChanges(input, changes)),
							},
							refName: scope.refName,
							parentCommitId: storage.kv.get<string>(AGENT_COMMIT) ?? null,
							turn,
							message,
							maxBytes: MAX_COMMIT_BODY_BYTES,
						},
						{
							get: () => storage.kv.get<LocalSave>(LOCAL_SAVE),
							put: (save) => storage.kv.put(LOCAL_SAVE, save),
							advance: (commit) => storage.kv.put(AGENT_COMMIT, commit),
							head: async () => (await runObject(repo.listCommitHistory(scope.refName, 1)))[0],
						},
					)
				}
				const firstTurn = () => storage.kv.get<number>(FIRST_TURN) ?? 1
				const recordCommit = async (turn: number, signal: AbortSignal): Promise<void> => {
					const commitId = storage.kv.get<string>(AGENT_COMMIT)
					if (commitId === undefined || storage.kv.get<string>(RECORDED_COMMIT) === commitId) {
						return
					}
					await call(api.recordWorkspaceCommit(sessionId, turn, commitId), { signal })
					storage.kv.put(RECORDED_COMMIT, commitId)
				}
				const workspaceFetch = createWorkspaceFetch({
					egress,
					storageProxy,
				})
				const fence = makeTurnFence<WorkspaceFenceResult>({
					get: () => storage.kv.get<FencedTurn>(NEWEST_TURN),
					put: (fenced) => storage.kv.put(NEWEST_TURN, fenced),
				})

				const prepare = async (
					turn: number,
					repositories: ReadonlyArray<RepositoryMount>,
					config: EnvironmentConfig | null,
					signal: AbortSignal,
					session: PreparedSession | undefined,
				): Promise<WorkspacePreparation> => {
					const binding =
						session?.machine_credentials === false
							? withoutMachineCredentials()
							: await refreshMachineCredentials(signal)
					if (binding === null) {
						return signal.aborted ? INTERRUPTED : { ok: false, credentials_unavailable: true }
					}
					if (signal.aborted) {
						return INTERRUPTED
					}
					await bindStorage(session?.storage).catch((error: unknown) => {
						fork(
							Effect.logWarning("Workspace storage could not be bound").pipe(
								Effect.annotateLogs({ error: String(error) }),
							),
						)
					})
					storage.kv.put(REPOSITORIES, repositories)
					const unavailable: Array<{ readonly resource_id: string; readonly message: string }> = []
					const notes: Array<{ readonly resource_id: string; readonly message: string }> = []
					for (const repository of repositories) {
						if (signal.aborted) {
							return INTERRUPTED
						}
						const needsToken =
							repository.requires_token === true && isAllowedHost(allowedHosts(), GITHUB_HOST)
						const withoutToken =
							needsToken && repository.token_not_copied === true && !hasRepoToken(repository.id)
						if (needsToken && !withoutToken) {
							const ready = await runPromise(tokens.awaitToken(repository.id), {
								signal,
							}).catch((error: unknown) => {
								if (signal.aborted) {
									return false
								}
								throw error
							})
							if (!ready) {
								if (signal.aborted) {
									return INTERRUPTED
								}
								unavailable.push({
									resource_id: repository.id,
									message: REPOSITORY_TOKEN_MISSING,
								})
								continue
							}
						}
						await initializeWorkspace((await workspace()).fs)
						// Let the caller retry a sandbox failure before a clone result is available.
						const task = repository.coding_task
						const cloned = await (
							task?.source_task
								? machine.command(
										[
											"sh",
											"-ec",
											'git show-ref --verify --quiet "refs/heads/$1" || git branch -m "checkfu/$2" "$1"',
											"sh",
											task.branch,
											task.source_task,
										],
										{ cwd: repository.mount_path, seconds: 30 },
										signal,
									)
								: withoutToken
									? keepClone(machine, repository, signal)
									: cloneRepository(machine, repository, signal, {
											depth: cloneDepthOf(repository.depth),
										})
						).catch((error: unknown) => {
							if (signal.aborted) {
								return null
							}
							if (isMachineStartFailed(error)) {
								return error
							}
							throw error
						})
						if (cloned === null || signal.aborted) {
							return INTERRUPTED
						}
						if (isMachineStartFailed(cloned)) {
							return { ok: false, machine_unavailable: true, message: cloned.message }
						}
						if (cloned.isError) {
							unavailable.push({
								resource_id: repository.id,
								message: isAllowedHost(allowedHosts(), GITHUB_HOST)
									? outputOf(cloned)
									: notAllowed(GITHUB_HOST),
							})
							continue
						}
						for (const message of cloneNotes(repository, cloned)) {
							notes.push({ resource_id: repository.id, message })
						}
					}
					const clonedCount = repositories.length - unavailable.length
					if (clonedCount > 0) {
						await machine.setUp(signal)
						// A save that fails leaves the clone in the first run's diff, which is a lesser fault than a failed turn.
						await saveCloneBaseline({
							turn,
							firstTurn: firstTurn(),
							repositories: clonedCount,
							recorded: storage.kv.get<string>(RECORDED_COMMIT) !== undefined,
							checkpoint: () => machine.checkpoint(signal),
							record: (before) => recordCommit(before, signal),
						}).catch((error: unknown) => {
							if (!signal.aborted) {
								fork(
									Effect.logWarning(
										"The cloned repository could not be saved before the first turn",
									).pipe(Effect.annotateLogs({ error: String(error) })),
								)
							}
						})
					}
					return signal.aborted
						? INTERRUPTED
						: {
								ok: true,
								machine_credentials: binding,
								environment_config: config,
								...(unavailable.length === 0 ? {} : { unavailable_repositories: unavailable }),
								...(notes.length === 0 ? {} : { repository_notes: notes }),
								...(hostMounts().length === 0 ? {} : { host_folders: hostMounts() }),
							}
				}
				let preparing: Promise<unknown> = Promise.resolve()
				const machineMounts = makeMachineMounts({
					kv: storage.kv,
					load: (signal) => runPromise(loadSessionMountPlan(artifacts, memory), { signal }),
					setUp: machine.setUp,
					engaged: machine.engaged,
					inMachine: machine.inMachine,
					memory: makeSessionMemoryWriteBack(memory),
					processes: () => (awakeMachine()?.processes ?? "none") !== "none",
				})

				const runBash = async (
					input: unknown,
					signal: AbortSignal,
					turn: number,
				): Promise<WorkspaceToolResult> => {
					const decoded = decodeBashToolArguments(input)
					if (Option.isNone(decoded)) {
						return failed(
							"bash takes `command`, and optionally `cwd`, a path, and `wait_seconds` and `timeout`, whole seconds up to 600.",
						)
					}
					const { command, cwd = WORKING_DIRECTORY, timeout, wait_seconds } = decoded.value
					let incarnation: string | undefined
					const inMachine = (argv: ReadonlyArray<string>, seconds: number) =>
						machine.command(
							argv,
							{
								cwd,
								seconds,
								onEnter: (owner) => {
									incarnation = owner
								},
							},
							signal,
						)
					const run = async () => {
						if (wait_seconds === undefined || (timeout !== undefined && timeout <= wait_seconds)) {
							return inMachine(["bash", "-c", command], timeout ?? BASH_SECONDS)
						}
						const { waitForCommand } = await import("./ProcessTools.ts")
						const id = newProcessId()
						return waitForCommand(
							{
								id,
								text: command,
								waitSeconds: wait_seconds,
								maxSeconds: timeout ?? BASH_BACKGROUND_SECONDS,
							},
							inMachine,
							() => {
								processStarted()
								return holdWake(
									{ id, command, turn, ...(incarnation === undefined ? {} : { incarnation }) },
									signal,
								)
							},
						)
					}
					return machineMounts
						.use(signal, async (unsaved, leftOut) =>
							withLeftOutMounts(
								withNotSavedMemory(
									await commandThenMemory(
										run,
										async (result) =>
											withNotSavedMemory(result, await machineMounts.saveAndTell(signal)),
										signal,
									),
									unsaved,
								),
								leftOut,
							),
						)
						.catch((error: unknown) => failed(messageOf(error)))
				}

				const awakeMachine = () => storage.kv.get<AwakeMachine>(AWAKE_MACHINE)
				/** The next look at the machine asks when this process ran. */
				const processStarted = (): void => {
					const awake = awakeMachine()
					if (awake !== undefined) {
						storage.kv.put(AWAKE_MACHINE, {
							...awake,
							processes: awake.processes === "running" ? "running" : "started",
						} satisfies AwakeMachine)
					}
				}
				const scriptWith =
					(access: {
						readonly internal?: true
						readonly passive?: true
						readonly owner?: string
						readonly onEnter?: (incarnation: string) => void
					}): MachineScript =>
					(script, args, options, signal) =>
						machine.script(
							["bash", "-c", script, "bash", ...args],
							{ ...options, ...access },
							signal,
						)
				const machineScript = scriptWith({})
				const passiveScript = scriptWith({ internal: true, passive: true })

				// A reservation survives a restart. Only a start still in flight can lack its pid temporarily.
				const startingProcesses = new Set<string>()
				const waking = () => storage.kv.get<ReadonlyArray<WakingProcess>>(WAKING) ?? []
				const holdWake = async (process: WakingProcess, signal: AbortSignal): Promise<WakeHold> => {
					// The session decides again when the process ends, so an unanswered question holds the wake.
					const taker = await call(api.resultTakenBy(sessionId, process.turn)).catch(() => null)
					if (taker !== null) {
						return taker
					}
					const held = waking()
					if (held.length >= MAX_WAKING_PROCESSES) {
						return "full"
					}
					const stopped = signal.aborted
					storage.kv.put(WAKING, [
						...held,
						{
							...process,
							command: process.command.slice(0, 200),
							...(stopped ? { stop: true as const } : {}),
						},
					])
					fork(checkWakesAfter(stopped ? 0 : WAKE_CHECK_MS))
					return "held"
				}
				const dropWake = (id: string): void => {
					const held = waking()
					if (held.some((process) => process.id === id)) {
						storage.kv.put(
							WAKING,
							held.filter((process) => process.id !== id),
						)
					}
				}
				/** Stops the processes a stopped turn left waiting to wake the session. */
				const stopWaking = (turn: number): void => {
					const held = waking()
					if (
						storage.kv.get(DISCARDED) !== true &&
						held.some((process) => process.turn === turn && process.stop !== true)
					) {
						storage.kv.put(
							WAKING,
							held.map((process) =>
								process.turn === turn ? { ...process, stop: true as const } : process,
							),
						)
						fork(checkWakesAfter(0))
					}
				}

				let wasInMachine = false
				const onActive = async <A>(
					work: (on: Files) => Promise<A>,
					onlyInMachine = false,
				): Promise<A> => {
					const inMachine = onlyInMachine || filesInMachine()
					if (wasInMachine && !inMachine) {
						opened = undefined
					}
					wasInMachine = inMachine
					return inMachine
						? work((await workspace()).shared())
						: onStored(async () => work((await workspace()).local))
				}

				const writeFiles = async (
					signal: AbortSignal,
					turn: AbortSignal,
					write: (files: Files) => Promise<string | undefined>,
				): Promise<string | undefined> => {
					try {
						noteLocalWrite()
						return await withCallSignal(signal, () => onActive(write), turn)
					} catch (error) {
						if (signal.aborted) {
							return TURN_ENDED
						}
						throw error
					}
				}

				const saveFiles = (
					token: TurnToken,
					taskId: WorkspaceTaskId,
					write: (fs: Workspace["fs"]) => Promise<void>,
				) =>
					Effect.promise(async (interrupted) => {
						if (storage.kv.get(DISCARDED) === true) {
							return WORKSPACE_DISCARDED
						}
						const written = await fence.runTask(
							token,
							taskId,
							interrupted,
							async (signal, turn) => {
								const error = await writeFiles(signal, turn, async ({ fs }) => {
									await write(fs)
									return undefined
								})
								return {
									kind: "tool",
									value: error === undefined ? { content: [], isError: false } : failed(error),
								}
							},
						)
						return written?.kind === "tool" && written.value.isError === false
							? undefined
							: TURN_ENDED
					})

				// Inside the call's own fenced task, so it is saved before the call answers.
				const saveWholeResult = async (
					tool: string,
					text: string,
					turn: number,
					taskId: number,
				): Promise<WorkspaceToolResult> => {
					const path = toolResultFilePath(turn, taskId, `${tool}.txt`)
					noteLocalWrite()
					await onActive(async (on) => {
						await writeFileIn(on.fs, path, text)
						await writeFileIn(on.fs, SESSION_STATE_IGNORE.path, SESSION_STATE_IGNORE.content)
					})
					return savedWorkspaceResult(tool, text, path)
				}

				const askApi = call

				const savedCommits = async (limit: number) => {
					if (storage.kv.get(DISCARDED) === true || !(await bindStorage())) {
						return null
					}
					const scope = resolveWorkspaceStorageScope(storage.kv, sessionId)
					return scope === null
						? null
						: runObject(repoStubs(scope.lineageId).listCommitHistory(scope.refName, limit))
				}
				/** Moves the session's ref to the commit `replace` makes, which its next machine starts from. */
				const replaceFiles = (
					turn: number,
					replace: (scope: WorkspaceStorageScope) => Promise<CommitRecord | null>,
					record: () => Promise<void>,
					turnWorkEnded: () => Promise<void>,
				): Promise<WorkspaceRestore> =>
					restoreWorkspace({
						saves: async () => storage.kv.get(DISCARDED) !== true && (await bindStorage()),
						turnWorkEnded,
						busy: machine.busy,
						sleep: async (then) => {
							await sleepNow(undefined, async () => {
								replacingFiles = true
								try {
									await Promise.allSettled(stored)
									// Files written without a machine since the last save are saved by nothing else.
									await saveLocalFiles(turn)
									await then()
								} finally {
									replacingFiles = false
								}
							})
						},
						uncommitted: () =>
							storage.kv.get<string>(AGENT_COMMIT) !== undefined || disk().headCommitId() === null
								? undefined
								: machine.savesCommits()
									? "not_committed"
									: "no_commits",
						restore: async () => {
							const scope = agentScope()
							return scope === null ? null : replace(scope)
						},
						adopt: (restored) => {
							storage.kv.put(AGENT_COMMIT, restored)
							storage.kv.delete(SLEEPING_OUTPUTS)
						},
						record,
					})
				const restoreTo = (
					turn: number,
					commitId: string,
					record: () => Promise<void>,
					turnWorkEnded: () => Promise<void>,
				): Promise<WorkspaceRestore> =>
					replaceFiles(
						turn,
						(scope) =>
							runObject(
								repoStubs(scope.lineageId).restoreCommit({
									refName: scope.refName,
									targetCommitId: commitId,
									author: "restore",
								}),
							),
						record,
						turnWorkEnded,
					)
				const subagentFiles = async (
					tool: string,
					subagent: SubagentWorkspace,
					turn: number,
				): Promise<WorkspaceToolResult> => {
					const { diffSubagent, mergeSubagent } = await import("./SubagentFiles.ts")
					const scope = (await bindStorage()) ? agentScope() : null
					if (scope === null) {
						return failed("This workspace saves no commits, so it takes none from a subagent.")
					}
					const repo = repoStubs(scope.lineageId)
					const bounds = () => runObject(repo.mergeBounds(scope.refName, subagent.refName))
					if (tool === "subagent_diff") {
						const { diffOfCommits } = await import("../Repo/CommitDiff.ts")
						const { isMergedPath } = await import("../Repo/RefMerge.ts")
						return diffSubagent(subagent, {
							bounds,
							diff: (from, to, maxPatchBytes) =>
								runObject(
									diffOfCommits(
										{
											getBlob: (sha256) => repo.getBlob(sha256),
											diffCommits: (before, after) =>
												Effect.map(repo.diffCommits(before, after), (entries) =>
													entries.filter(({ path }) => isMergedPath(path)),
												),
										},
										from,
										to,
										maxPatchBytes,
									),
								),
							limits: workspaceOutputLimits(tool),
						})
					}
					return mergeSubagent(subagent, {
						bounds,
						merge: async () => {
							let merged: RefMerge | undefined
							const { status } = await replaceFiles(
								turn,
								async ({ lineageId, refName }) => {
									merged = await runObject(
										repoStubs(lineageId).mergeRef({
											refName,
											sourceRef: subagent.refName,
											label: subagent.id,
											author: "merge",
											message: `merge subagent ${subagent.id}`,
										}),
									)
									return merged.commit
								},
								() => Promise.resolve(),
								() => Promise.resolve(),
							)
							return status === "restored" || status === "unknown_commit" ? merged : status
						},
					})
				}

				const answer = async (
					call: WorkspaceToolCall,
					signal: AbortSignal,
					turn: number,
					taskId: number,
				): Promise<WorkspaceToolResult> => {
					if (call.name === "browser") {
						const config = environmentConfig()
						if (
							config?.type !== "self_hosted" ||
							config.browser?.type !== "cdp" ||
							config.networking.type !== "unrestricted"
						) {
							return failed("This environment has no self-hosted browser.")
						}
						const { browserCommand } = await import("./CdpBrowser.ts")
						const argv = browserCommand(config.browser.url, call.arguments)
						if (!argv) {
							return failed(
								hasPublicHost(config.browser.url)
									? "Supply an HTTP or HTTPS page URL and a JavaScript expression."
									: "The environment's browser needs a public wss address.",
							)
						}
						return machine.command(argv, { cwd: WORKING_DIRECTORY, seconds: 30 }, signal)
					}
					if (call.name === BASH_TOOL.name) {
						return runBash(call.arguments, signal, turn)
					}
					if (call.name.startsWith("process_")) {
						const { isProcessTool, runProcessTool } = await import("./ProcessTools.ts")
						if (isProcessTool(call.name)) {
							const { name } = call
							const starts = name === "process_start"
							let starting: string | undefined
							const run = scriptWith({
								onEnter: (incarnation) => {
									if (starting === undefined) {
										return
									}
									storage.kv.put(
										WAKING,
										waking().map((held) =>
											held.id === starting ? { ...held, incarnation } : held,
										),
									)
								},
							})
							const result = await (starts ? machineMounts.ensure(signal) : Promise.resolve())
								.then(() =>
									runProcessTool(
										name,
										call.arguments,
										run,
										{
											workingDirectory: WORKING_DIRECTORY,
											newId: newProcessId,
											sleep: pause,
											wake: (id, command) => {
												starting = id
												startingProcesses.add(id)
												return holdWake({ id, command, turn }, signal)
											},
											sawEnd: dropWake,
										},
										signal,
									),
								)
								.finally(() => {
									if (starting !== undefined) {
										startingProcesses.delete(starting)
									}
								})
								.catch((error: unknown) => failed(messageOf(error)))
							if (starts) {
								processStarted()
							}
							if (call.name !== "process_list" || result.isError) {
								return result
							}
							const services = await runPromise(machine.serviceStatus())
							return services.length === 0
								? result
								: {
										...result,
										content: [
											...result.content,
											{ type: "text", text: "Environment services\n" + JSON.stringify(services) },
										],
									}
						}
					}
					if (call.name === COPY_FILE_TOOL.name) {
						const copy = decodeCopyFileArguments(call.arguments)
						if (Option.isNone(copy)) {
							return failed("Provide source and destination paths for copy_file.")
						}
						try {
							noteLocalWrite()
							await onActive((on) => copyMountedFile(on.fs, copy.value, signal))
							return answered(`Copied to ${copy.value.path}.`)
						} catch (error) {
							return failed(messageOf(error))
						}
					}
					if (call.name === HISTORY_TOOL.name) {
						const { workspaceHistory } = await import("./WorkspaceHistoryTools.ts")
						return workspaceHistory(call.arguments, savedCommits).catch((error: unknown) =>
							failed(messageOf(error)),
						)
					}
					if (call.name === DIFF_TOOL.name) {
						const { workspaceDiff } = await import("./WorkspaceHistoryTools.ts")
						return workspaceDiff(call.arguments, {
							commits: savedCommits,
							diff: async (from, to, maxPatchBytes) => {
								const scope = resolveWorkspaceStorageScope(storage.kv, sessionId)
								if (scope === null) {
									throw new Error("The workspace saves no commits.")
								}
								const { diffOfCommits } = await import("../Repo/CommitDiff.ts")
								return runObject(diffOfCommits(repoStubs(scope.lineageId), from, to, maxPatchBytes))
							},
							limits: workspaceOutputLimits(call.name),
						}).catch((error: unknown) => failed(messageOf(error)))
					}
					if (call.name === RESTORE_TOOL.name) {
						const { workspaceRestore } = await import("./WorkspaceHistoryTools.ts")
						return workspaceRestore(call.arguments, (commitId) =>
							restoreTo(
								turn,
								commitId,
								() => Promise.resolve(),
								() => Promise.resolve(),
							),
						).catch((error: unknown) => failed(messageOf(error)))
					}
					if (call.name === CHANNEL_MESSAGE_TOOL.name) {
						const { sendChannelMessage } = await import("./ChannelMessageTool.ts")
						return onActive((on) =>
							sendChannelMessage(call.arguments, {
								capture: (directory) => on.capture(directory, signal),
								saveFile: (capturePath, bytes) =>
									askApi(api.sessionFileSave(sessionId, turn, capturePath, bytes), { signal }),
								send: (conversationId, text, files, takeReplies) =>
									askApi(
										api.sessionChannelMessage(
											sessionId,
											turn,
											conversationId,
											text,
											files,
											...(takeReplies ? ([true] as const) : []),
										),
										{ signal },
									),
							}),
						).catch((error: unknown) =>
							failed(
								signal.aborted
									? "The turn was interrupted while sending the message. It may have been sent."
									: messageOf(error),
							),
						)
					}
					if (call.name.startsWith("subagent_")) {
						const { runSubagentTool } = await import("./SubagentTools.ts")
						const run = () =>
							runSubagentTool(
								call.name,
								call.arguments,
								(body) => {
									// A call stopped while it waited its turn would still be sent.
									signal.throwIfAborted()
									return askApi(api.sessionSubagent(sessionId, turn, taskId, body), { signal })
								},
								(subagent) => subagentFiles(call.name, subagent, turn),
							).catch((error: unknown) => failed(messageOf(error)))
						if (call.name !== "subagent_start") {
							return run()
						}
						const started = lastSubagentStart.then(run)
						lastSubagentStart = started
						return started
					}
					if (call.name === CONNECTION_REQUEST_TOOL.name) {
						const { requestConnection } = await import("./ConnectionRequestTool.ts")
						return requestConnection(call.arguments, (service) =>
							askApi(api.sessionConnectionRequest(sessionId, turn, service), { signal }),
						).catch((error: unknown) => failed(messageOf(error)))
					}
					if (call.name === ARTIFACT_TOOL.name) {
						const { saveArtifact } = await import("./ArtifactTool.ts")
						return onActive((on) =>
							saveArtifact(
								call.arguments,
								{
									capture: (directory) => on.capture(directory, signal),
									checkSource: (madeFrom, paths) =>
										askApi(api.sessionArtifactSourceCheck(sessionId, turn, madeFrom, paths), {
											signal,
										}),
									saveFile: (capturePath, bytes) =>
										askApi(api.sessionFileSave(sessionId, turn, capturePath, bytes), { signal }),
									saveArtifact: (name, entries, madeFrom) =>
										askApi(api.sessionArtifactSave(sessionId, turn, name, entries, madeFrom), {
											signal,
										}),
									checkUpdate: (saveTo, files, remove) =>
										askApi(api.sessionArtifactUpdateCheck(sessionId, turn, saveTo, files, remove), {
											signal,
										}),
									updateArtifact: (saveTo, entries, remove) =>
										askApi(api.sessionArtifactUpdate(sessionId, turn, saveTo, entries, remove), {
											signal,
										}),
								},
								signal,
							),
						).catch((error: unknown) => {
							if (signal.aborted) {
								return failed(
									"The turn was interrupted while saving the artifact. Save it again to check the result.",
								)
							}
							return failed(messageOf(error))
						})
					}
					const outside = filePathRefusal(call, hostFolders())
					if (outside !== undefined) {
						return failed(outside)
					}
					const onlyInMachine = inHostFolder(call, hostFolders())
					if (!onlyInMachine && !READ_ONLY_WORKSPACE_TOOLS.has(call.name)) {
						if (cachedLocalWrites !== true) {
							storage.kv.put(LOCAL_WRITES, true)
							cachedLocalWrites = true
						}
						noteLocalWrite()
					}
					const refused = grepPatternRefusal(call)
					if (refused !== undefined) {
						return failed(refused)
					}
					return withCallSignal(signal, () =>
						onActive(
							(on) => on.tools.execute(asLiteral(call), { abortSignal: signal }),
							onlyInMachine,
						),
					)
				}

				const sleepAfter = (after: Duration.Duration): Effect.Effect<void> =>
					Effect.suspend(() =>
						idle
							.schedule(SLEEP, { after, payload: null })
							.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie),
					)
				/** Keeps a check planned within the idle time, so that work in the machine never puts it off. */
				const checkLater = Effect.gen(function* () {
					const { idleMs } = machineSize()
					const planned = (yield* idle.getStatus(SLEEP))?.scheduledAt ?? 0
					const ahead = planned - (yield* Clock.currentTimeMillis)
					if (ahead <= 0 || ahead > idleMs) {
						yield* sleepAfter(Duration.millis(idleMs))
					}
				}).pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
				const failedMemorySaves = () => storage.kv.get<number>(FAILED_MEMORY_SAVES) ?? 0
				const retrySleep = Effect.suspend(() => {
					const { idleMs } = machineSize()
					return sleepAfter(
						Duration.millis(
							failedMemorySaves() > 0 ? Math.min(idleMs, RECHECK_MS) : machine.sleepRetryMs(idleMs),
						),
					)
				})
				/**
				 * Stops the machine. On idle a save of its memory folders that fails keeps it up,
				 * for one try less than MEMORY_SAVE_ATTEMPTS.
				 */
				const sleepNow = async (
					stillIdle: (() => boolean) | undefined,
					then?: () => Promise<void>,
				): Promise<boolean> => {
					const lost = await machine.gone()
					if (stillIdle !== undefined && !stillIdle()) {
						return false
					}
					const { notSaved, unanswered } = lost
						? machineMounts.lost()
						: await machineMounts.save().catch((error: unknown) => {
								void runPromise(
									Effect.logWarning("Memory mount sync failed before sleep", sessionId, error),
								)
								return { notSaved: [MEMORY_UNREAD], unanswered: true }
							})
					if (stillIdle !== undefined && !stillIdle()) {
						return false
					}
					if (unanswered && stillIdle !== undefined) {
						const failures = failedMemorySaves() + 1
						if (failures < MEMORY_SAVE_ATTEMPTS) {
							storage.kv.put(FAILED_MEMORY_SAVES, failures)
							throw new Error("The memory folders could not be saved before sleep.")
						}
					}
					storage.kv.delete(FAILED_MEMORY_SAVES)
					return machine.sleep(async (slept) => {
						if (slept) {
							if (unanswered) {
								void runPromise(Effect.logError("Machine stopped with memory not saved", sessionId))
							}
							machineMounts.forget(notSaved)
							storage.kv.delete(AWAKE_MACHINE)
							if (waking().length > 0) {
								await runPromise(checkWakesAfter(0))
							}
						}
						await then?.()
					}, stillIdle)
				}
				const saves: WorkspaceSaveStore = {
					get: () => storage.kv.get<WorkspaceSave>(WORKSPACE_SAVE),
					put: (save) => storage.kv.put(WORKSPACE_SAVE, save),
				}
				const saveTurn = async (
					turn: number,
					signal: AbortSignal,
					message?: string,
				): Promise<void> => {
					await machineMounts.save(signal).catch((error: unknown) => {
						if (!signal.aborted) {
							void runPromise(
								Effect.logWarning("Memory mount sync failed at checkpoint", sessionId, error),
							)
						}
					})
					await saveLocalFiles(turn, message)
					await machine.checkpoint(signal, message)
					await recordCommit(turn, signal)
				}
				// A newer turn's own save covers a pending one, so the fence refuses this one then.
				const finishSave = Effect.promise(async () => {
					const pending = saves.get()
					if (pending?._tag !== "Pending" || storage.kv.get(DISCARDED) === true) {
						return
					}
					const step = await fence.save({ turn: pending.turn }, (signal) =>
						finishPendingSave(saves, (bounded) => saveTurn(pending.turn, bounded), signal),
					)
					if (step?._tag === "RetryLater") {
						await runPromise(retrySaveLater)
					} else if (step?.save._tag === "Failed") {
						await runPromise(
							Effect.logError("Workspace save failed", sessionId, pending.turn, step.save.message),
						)
					} else if (step?.save._tag === "Saved") {
						await runPromise(
							Effect.logInfo("Pending workspace save finished", sessionId, pending.turn),
						)
					}
				})
				const pendingSave = yield* makeCallback(FINISH_SAVE, (_: null) => finishSave)
				const retrySaveLater = Effect.suspend(() =>
					pendingSave
						.schedule(FINISH_SAVE, { after: Duration.millis(PENDING_SAVE_RETRY_MS), payload: null })
						.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie),
				)
				const putToSleep = (stillIdle: () => boolean) =>
					Effect.promise(() => sleepNow(stillIdle)).pipe(
						Effect.flatMap((slept) =>
							slept
								? Effect.logInfo("Machine asleep", sessionId)
								: machine.awake()
									? checkLater
									: Effect.void,
						),
						Effect.catchCause((cause) =>
							Effect.andThen(
								Effect.logError("Machine not put to sleep", sessionId, cause),
								retrySleep,
							),
						),
					)
				const machineUses = makeMachineUses({
					kv: storage.kv,
					now: Date.now,
					newId: () => `machine_${crypto.randomUUID()}`,
					record: (use) => call(api.reportMachineTime(sessionId, use)),
					reportAfter: (ms) => fork(reportUsesAfter(ms)),
				})
				const usesReport = yield* makeCallback(REPORT_MACHINE_USES, (_: null) =>
					Effect.promise(machineUses.report),
				)
				const reportUsesAfter = (ms: number) =>
					usesReport
						.schedule(REPORT_MACHINE_USES, { after: Duration.millis(ms), payload: null })
						.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
				/** Runs machine work no tool call reports, and records the time it took. */
				const metered = <A>(
					reason: MachineUse["reason"],
					turn: number,
					signal: AbortSignal,
					work: () => Promise<A>,
				): Promise<A> =>
					withCallSignal(
						signal,
						async () => {
							await reportProcesses()
							try {
								return await work()
							} finally {
								const used = machineTime()
								if (used !== undefined) {
									machineUses.add({ reason, turn, machine: used })
								}
							}
						},
						signal,
					)

				/**
				 * Asks the machine when its background processes ran, unless it was asked lately, so that
				 * their time is recorded before the work that starts now.
				 */
				const reportProcesses = async (): Promise<void> => {
					const awake = awakeMachine()
					if (
						awake !== undefined &&
						awake.processes !== "none" &&
						machine.awake() &&
						Date.now() - awake.reportedTo >= MACHINE_USE_REPORT_MS
					) {
						await machine.shouldStayAwake()
					}
				}
				/** A process left running is work too, so pausing new work ends it at the next idle check. */
				const workPaused = () =>
					call(api.newWorkPaused(sessionId)).catch((error: unknown) => {
						void runPromise(Effect.logWarning("Pause not read", sessionId, error))
						return false
					})
				/** When a machine that only processes hold stops at the latest. */
				const heldUntil = (workedAt: number): number => {
					const seconds =
						environmentConfig()?.machine?.max_awake_seconds ?? DEFAULT_MACHINE_MAX_AWAKE_SECONDS
					return workedAt + seconds * 1000
				}
				const hostSilence = Effect.flatMap(
					machines,
					(chosen) => chosen.silence ?? Effect.succeed(null),
				).pipe(Effect.orElseSucceed(() => null))
				const machineStatus = async (): Promise<MachineStatus> => {
					if (storage.kv.get(DISCARDED) === true || !machine.engaged()) {
						return { services: [], machine: null, working: false }
					}
					const silence = machine.awake() ? await runPromise(hostSilence) : null
					if (silence !== null) {
						return { services: [], machine: { state: "unknown", ...silence }, working: false }
					}
					if (machine.busy() || machine.prewarming()) {
						return {
							services: await runPromise(machine.serviceStatus()),
							machine: { state: "awake", reason: "command", sleepsAt: null },
							working: true,
						}
					}
					const untold = waking().length > 0
					if (!machine.awake()) {
						return { services: [], machine: { state: "asleep" }, working: untold }
					}
					noteAwake()
					const { workedAt = Date.now(), processes = "none" } = awakeMachine() ?? {}
					const [services, runs] = await Promise.all([
						runPromise(machine.serviceStatus()),
						// A machine that does not answer may still run one.
						processes === "none"
							? false
							: machine.processesRun().then((answer) => answer !== false),
					])
					const idleUntil = workedAt + machineSize().idleMs
					const held = runs || untold
					return {
						services,
						machine: {
							state: "awake",
							reason: held ? "background_process" : "idle_timer",
							sleepsAt: held ? Math.max(idleUntil, heldUntil(workedAt)) : idleUntil,
						},
						working: held,
					}
				}
				/** How long until the machine is looked at again, or undefined when it is to sleep now. */
				const nextCheck = async (
					held: Awaited<ReturnType<typeof machine.shouldStayAwake>>,
				): Promise<number | undefined> => {
					const { idleMs } = machineSize()
					if (machine.busy() || held === "unanswered") {
						return Math.min(idleMs, RECHECK_MS)
					}
					const workedAt = awakeMachine()?.workedAt ?? 0
					const quietMs = Date.now() - workedAt
					if (quietMs < idleMs) {
						return idleMs - quietMs
					}
					if (!held) {
						return undefined
					}
					const leftMs = heldUntil(workedAt) - Date.now()
					if (leftMs > 0 && !(await workPaused())) {
						return Math.min(idleMs, leftMs)
					}
					await runPromise(Effect.logInfo("Machine stopped with processes running", sessionId))
					return undefined
				}
				/** Starts the record of a machine that was awake before this version kept one. */
				const noteAwake = (): void => {
					if (machine.awake() && awakeMachine() === undefined) {
						const now = Date.now()
						storage.kv.put(AWAKE_MACHINE, {
							workedAt: now,
							reportedTo: now,
							processes: "started",
							work: [],
						} satisfies AwakeMachine)
					}
				}
				// The next check is scheduled outside this run: the scheduler takes a schedule made inside it for
				// a retry, and spaces those further and further apart.
				const idle = yield* makeCallback(SLEEP, (_: null) =>
					Effect.promise(async () => {
						noteAwake()
						const stillIdle = machine.idleGuard()
						const next = await nextCheck(await machine.shouldStayAwake())
						if (next !== undefined) {
							await runPromise(sleepAfter(Duration.millis(next)))
						} else if (await tellWakes()) {
							// The turn that starts now reads what the process left in this machine.
							await runPromise(
								sleepAfter(Duration.millis(Math.min(machineSize().idleMs, RECHECK_MS))),
							)
						} else {
							await runPromise(putToSleep(stillIdle))
						}
					}),
				)

				const tellEnded = async (
					process: WakingProcess,
					ownerOf: ReturnType<typeof machine.processOwners>,
				): Promise<"waiting" | "done"> => {
					if (startingProcesses.has(process.id)) {
						return "waiting"
					}
					const owner = process.end === undefined ? await ownerOf(process.incarnation) : undefined
					const run =
						owner === undefined ? undefined : scriptWith({ internal: true, passive: true, owner })
					if (process.stop === true) {
						if (run !== undefined) {
							const { stopProcess } = await import("./ProcessTools.ts")
							await stopProcess(run, process.id, new AbortController().signal)
						}
						return "done"
					}
					const { processEnd, wakeMessage } = await import("./ProcessWakes.ts")
					const end =
						process.end ?? (await processEnd(process.id, run, new AbortController().signal))
					if (end === undefined) {
						return "done"
					}
					const current = waking().find((held) => held.id === process.id)
					if (end === "running" || current === undefined || current.stop === true) {
						return "waiting"
					}
					storage.kv.put(
						WAKING,
						waking().map((held) => (held.id === process.id ? { ...held, end } : held)),
					)
					const taken = await call(
						api.wakeSession(sessionId, {
							process_id: process.id,
							turn: process.turn,
							text: wakeMessage(process, end),
						}),
					)
					return taken ? "done" : "waiting"
				}
				/** Tells the session of each process that ended, and whether it was told of one. */
				const tellWakes = async (): Promise<boolean> => {
					let told = false
					const ownerOf = machine.processOwners()
					for (const process of waking()) {
						const answer = await tellEnded(process, ownerOf).catch((error: unknown) => {
							void runPromise(
								Effect.logWarning("Process end not told", sessionId, process.id, error),
							)
							return "waiting" as const
						})
						if (answer === "done") {
							dropWake(process.id)
							told = true
						}
					}
					return told
				}
				const wakeCheck = yield* makeCallback(CHECK_WAKES, (_: null) =>
					Effect.promise(async () => {
						await tellWakes()
						if (waking().length > 0) {
							await runPromise(checkWakesAfter(WAKE_CHECK_MS))
						}
					}),
				)
				const checkWakesAfter = (ms: number) =>
					wakeCheck
						.schedule(CHECK_WAKES, { after: Duration.millis(ms), payload: null })
						.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)

				const checkpointAt = (token: TurnToken, message?: string) =>
					Effect.promise(async () => {
						if (storage.kv.get(DISCARDED) !== true) {
							await fence.save(token, async (signal) => {
								await machine.settledSetup()
								if (signal.aborted) {
									return
								}
								const ended = await checkpointSave(
									saves,
									token.turn,
									(bounded) => saveTurn(token.turn, bounded, message),
									signal,
								)
								if (ended._tag === "TimedOut") {
									await runPromise(
										Effect.logWarning(
											"Workspace save left pending after its budget",
											sessionId,
											token.turn,
										),
									)
									await runPromise(retrySaveLater)
								}
							})
						}
					})

				const eraseStored = (keep: ReadonlyArray<string>): void => {
					storage.transactionSync(() => {
						purgeTables({ exec: (query) => storage.sql.exec(query) })
						for (const [key] of storage.kv.list()) {
							if (!keep.includes(key)) {
								storage.kv.delete(key)
							}
						}
					})
					cachedLocalWrites = undefined
				}
				/** Whether the machine can still be removed: not once its environment takes no runner again. */
				const canReachMachine = async (): Promise<boolean> => {
					const pinned = preparedEnvironment()
					if (pinned?.config?.type !== "self_hosted" || pinned.environment_id === undefined) {
						return true
					}
					const takesRunner = await call(api.environmentTakesRunner(pinned.environment_id)).catch(
						(error: unknown) => {
							void runPromise(Effect.logWarning("Environment not read", sessionId, error))
							return true
						},
					)
					if (!takesRunner) {
						await runPromise(
							Effect.logWarning("Machine given up: its environment takes no runner again").pipe(
								Effect.annotateLogs({ environment_id: pinned.environment_id }),
							),
						)
					}
					return takesRunner
				}

				return {
					fetch: Effect.gen(function* () {
						const request = yield* HttpServerRequest.toWeb(
							yield* HttpServerRequest.HttpServerRequest,
						)
						if (storage.kv.get(DISCARDED) === true) {
							return HttpServerResponse.text(
								"The session has ended and its workspace was discarded.",
								{
									status: 403,
								},
							)
						}
						return HttpServerResponse.fromWeb(yield* Effect.promise(() => workspaceFetch(request)))
					}).pipe(Effect.orDie),
					prewarm: (token: TurnToken, when: "on_tool_call" | "at_turn_start") =>
						Effect.promise(async () => {
							const pinned = preparedEnvironment()
							if (
								pinned?.turn !== token.turn ||
								pinned.config?.type !== "cloud" ||
								storage.kv.get(DISCARDED) === true ||
								(when === "at_turn_start" &&
									storage.kv.get<number>(LAST_COMMAND_TURN) !== token.turn - 1)
							) {
								return
							}
							await fence.run(token, async (signal) => {
								if (await machine.prewarm(signal)) {
									const { idleMs } = machineSize()
									const unusedMs = Math.min(UNUSED_PREWARM_MS, idleMs)
									const now = Date.now()
									storage.kv.put(AWAKE_MACHINE, {
										workedAt: now + unusedMs - idleMs,
										reportedTo: now,
										processes: "none",
										work: [],
									} satisfies AwakeMachine)
									await runObject(sleepAfter(Duration.millis(unusedMs)))
								}
							})
						}),
					enter: (token: TurnToken): Effect.Effect<boolean> =>
						Effect.promise(
							async () =>
								storage.kv.get(DISCARDED) !== true &&
								(await fence.enter(token)) &&
								storage.kv.get(DISCARDED) !== true,
						),
					interrupt: (token: TurnToken): Effect.Effect<void> =>
						Effect.sync(() => {
							fence.interrupt(token)
							stopWaking(token.turn)
						}),
					verify: (token: TurnToken, step: RunVerifyStep): Effect.Effect<RunVerification> =>
						Effect.promise(async () => {
							const verification =
								storage.kv.get(DISCARDED) === true
									? undefined
									: await fence.run(token, (signal) =>
											metered("verify", token.turn, signal, () => machine.verify(step, signal)),
										)
							return (
								verification ?? {
									status: "error" as const,
									exit_code: null,
									duration_ms: 0,
									output_excerpt: "The turn's machine is no longer this session's.",
								}
							)
						}),
					checkpoint: (token: TurnToken) => checkpointAt(token),
					// A person's edit comes between turns, so an interrupted last turn does not refuse it.
					editFile: (token: TurnToken, edit: WorkspaceEdit): Effect.Effect<string | undefined> =>
						Effect.promise(async () => {
							if (storage.kv.get(DISCARDED) === true) {
								return WORKSPACE_DISCARDED
							}
							let answer: string | undefined = TURN_ENDED
							await fence.save(token, async (signal) => {
								answer = await metered("request", token.turn, signal, () =>
									writeFiles(
										signal,
										signal,
										async (files) =>
											(await editRefusal(files, edit)) ??
											(await applyEdit(files.fs, edit).then(
												() => undefined,
												(error: unknown) => {
													const refused = machineWriteRefusal(
														error,
														edit.type === "move" ? edit.to : edit.path,
													)
													if (refused === undefined) {
														throw error
													}
													return refused
												},
											)),
									),
								)
							})
							return answer
						}).pipe(
							Effect.filterOrElse(
								(refused) => refused !== undefined,
								() => Effect.as(checkpointAt(token, editMessage(edit)), undefined),
							),
						),
					// An ended turn's interruption does not stop a person from using the machine, so this
					// runs as the turn's save does rather than as one of its calls.
					process: (token: TurnToken, call: ProcessCall): Effect.Effect<ProcessAnswer> =>
						Effect.promise(async (): Promise<ProcessAnswer> => {
							if (storage.kv.get(DISCARDED) === true) {
								return {
									type: "refused",
									message: WORKSPACE_DISCARDED,
								}
							}
							if (call.type === "start") {
								if (preparedEnvironment() === undefined) {
									return {
										type: "refused",
										message:
											"The session has no machine until its first turn has started. Send it a message first.",
									}
								}
							} else if (!machine.awake()) {
								return call.type === "list" ? { type: "list", processes: [] } : { type: "missing" }
							}
							if (machine.awake() && (await runPromise(hostSilence)) !== null) {
								return { type: "unavailable", reason: NO_RUNNER }
							}
							const { answerProcessCall, failedProcessCall } = await import("./ProcessCalls.ts")
							const answered = await fence
								.save(token, (signal) =>
									metered("request", token.turn, signal, async () => {
										const starts = call.type === "start"
										if (starts) {
											await initializeWorkspace((await workspace()).fs)
											try {
												await machineMounts.ensure(signal)
											} catch (error) {
												signal.throwIfAborted()
												return (
													failedProcessCall(error) ?? {
														type: "unavailable" as const,
														reason: `The process was not started, because the session's mounts could not be put in place: ${messageOf(error)}`,
													}
												)
											}
										} else {
											await runPromise(checkLater)
										}
										const answer = await answerProcessCall(
											call,
											starts ? machineScript : passiveScript,
											{ workingDirectory: WORKING_DIRECTORY, newId: newProcessId },
											signal,
										).finally(() => {
											if (starts) {
												processStarted()
											}
										})
										if (call.type === "stop" && answer.type === "stopped") {
											dropWake(call.id)
										}
										return answer
									}),
								)
								.catch((error: unknown) => {
									const known = failedProcessCall(error)
									if (known === undefined) {
										throw error
									}
									return known
								})
							return (
								answered ?? {
									type: "refused",
									message: "A new turn of the session started meanwhile. Try again.",
								}
							)
						}),
					restore: (commitId: string, turn: number): Effect.Effect<WorkspaceRestore> =>
						Effect.promise((signal) =>
							restoreTo(turn, commitId, () => recordCommit(turn, signal), fence.drain),
						),
					runTool: (call: WorkspaceToolCall, token: TurnToken, taskId: number) =>
						Effect.promise(async (interrupted) => {
							if (storage.kv.get(DISCARDED) === true) {
								return failed(WORKSPACE_DISCARDED)
							}
							const ended = await fence.runTask(token, taskId, interrupted, (signal, turn) =>
								withCallSignal(
									signal,
									async () => {
										try {
											await reportProcesses()
											await initializeWorkspace((await workspace()).fs)
											const raw = await answer(call, signal, token.turn, taskId)
											const whole = oversizedWorkspaceText(call.name, raw)
											const value =
												whole === undefined
													? boundWorkspaceResult(call.name, raw)
													: await saveWholeResult(call.name, whole, token.turn, taskId).catch(() =>
															boundWorkspaceResult(call.name, raw),
														)
											const machine = machineTime()
											if (
												machine !== undefined &&
												(call.name === "bash" || call.name === "process_start")
											) {
												storage.kv.put(LAST_COMMAND_TURN, token.turn)
											}
											return {
												kind: "tool",
												value:
													machine === undefined || signal.aborted ? value : { ...value, machine },
											}
										} finally {
											// Nobody may read the answer of a call that was stopped, so it does not say the time.
											const used = signal.aborted ? machineTime() : undefined
											if (used !== undefined) {
												machineUses.add({
													reason: "interrupted_call",
													turn: token.turn,
													machine: used,
												})
											}
										}
									},
									turn,
								),
							)
							return ended?.kind === "tool"
								? ended.value
								: failed("This turn has ended; the workspace no longer accepts its calls.")
						}),
					writeScriptOutput: (
						path: string,
						content: string | Uint8Array,
						token: TurnToken,
						taskId: WorkspaceTaskId,
					): Effect.Effect<string | undefined> =>
						isScriptOutputPath(path)
							? saveFiles(token, taskId, (fs) => writeFileIn(fs, path, content))
							: Effect.succeed(`Scripts can only save files under ${SCRIPT_OUTPUT.directory}.`),
					saveToolResultFiles: (
						files: ReadonlyArray<ToolResultFile>,
						token: TurnToken,
						taskId: number,
					) =>
						saveFiles(token, `tool-result:${taskId}`, async (fs) => {
							for (const { name, content } of files) {
								if (!isToolResultFileName(name)) {
									throw new Error("Invalid tool result file name.")
								}
								await writeFileIn(fs, toolResultFilePath(token.turn, taskId, name), content)
							}
							await writeFileIn(fs, SESSION_STATE_IGNORE.path, SESSION_STATE_IGNORE.content)
						}).pipe(Effect.map((error) => error === undefined)),
					listOutputs: (turn: number): Effect.Effect<OutputsListing | null> =>
						Effect.promise(async () =>
							storage.kv.get(DISCARDED) === true
								? { ok: true, files: [], skipped: [] }
								: ((await fence.run({ turn }, (signal) => {
										if (!machine.engaged() && !hasLocalWrites()) {
											return Promise.resolve<OutputsListing>({ ok: true, files: [], skipped: [] })
										}
										const task =
											turn === firstTurn()
												? mounted().find((repo) => repo.coding_task !== undefined)
												: undefined
										const held =
											task === undefined && machine.asleep()
												? storage.kv.get<OutputsListing>(SLEEPING_OUTPUTS)
												: undefined
										return held === undefined
											? withCallSignal(
													signal,
													async () => {
														if (task?.coding_task && machine.engaged()) {
															await machine.command(
																codingArtifacts(
																	task.mount_path,
																	SESSION_OUTPUTS_PATH,
																	task.coding_task.branch,
																),
																{ cwd: WORKING_DIRECTORY, seconds: 30 },
																signal,
															)
														}
														return onActive((on) => on.outputs.list())
													},
													signal,
												)
											: Promise.resolve(held)
									})) ?? null),
						),
					readOutputs: (
						turn: number,
						files: ReadonlyArray<OutputRead>,
					): Effect.Effect<ReadonlyArray<OutputBytes> | null> =>
						Effect.promise(async () =>
							storage.kv.get(DISCARDED) === true
								? []
								: ((await fence.run({ turn }, (signal) =>
										withCallSignal(signal, () => onActive((on) => on.outputs.read(files)), signal),
									)) ?? null),
						),
					stopTask: (token: TurnToken, taskId: WorkspaceTaskId) =>
						Effect.promise(() => fence.stopTask(token, taskId)),
					machineStatus: () => Effect.promise(machineStatus),
					environmentBuild: (id: string, config: EnvironmentConfig, action: "read" | "rebuild") =>
						Effect.promise(async (): Promise<EnvironmentBuild> => {
							const plan = machineSetupOf(config)
							if (sessionId !== `build-${id}` || config.type !== "cloud" || !hasSetup(plan)) {
								throw new Error("Invalid environment build target.")
							}
							if (action === "rebuild") {
								if (rebuilding !== undefined) {
									return { state: "pending", started_at: rebuilding, finished_at: null }
								}
								storage.kv.put(ENVIRONMENT_CONFIG, { turn: 0, config, environment_id: id })
								rebuilding = DateTime.formatIso(DateTime.nowUnsafe())
								try {
									await buildLayerFor(id, config.env ?? {}, undefined, true)(plan)
								} finally {
									rebuilding = undefined
									storage.kv.delete(ENVIRONMENT_CONFIG)
								}
							}
							return layerStatus(layers, id, plan)
						}),
					prepare: (
						token: TurnToken,
						repositories: ReadonlyArray<RepositoryMount>,
						config: EnvironmentConfig | null,
						environmentId: string,
						gitIdentity?: AgentGitIdentity,
						folders: RunnerMounts = [],
						session?: PreparedSession,
					): Effect.Effect<WorkspacePreparation> =>
						Effect.promise(async () => {
							if (storage.kv.get(DISCARDED) === true || !(await fence.enter(token))) {
								return INTERRUPTED
							}
							if (token.first === true) {
								storage.kv.put(FIRST_TURN, token.turn)
							}
							if (gitIdentity === undefined) {
								storage.kv.delete(GIT_IDENTITY)
							} else {
								storage.kv.put(GIT_IDENTITY, gitIdentity)
							}
							if (!sameMounts(folders, hostMounts())) {
								storage.kv.put(HOST_FOLDERS, folders)
								opened = undefined
							}
							const next = fence.run(token, (signal) =>
								preparing.then(async () => {
									await machine.settledSetup()
									if (signal.aborted) {
										return INTERRUPTED
									}
									const previous = preparedEnvironment()
									const pinned = pinWorkspaceEnvironment(previous, token, config, environmentId)
									if (previous !== pinned) {
										storage.kv.put(ENVIRONMENT_CONFIG, pinned)
									}
									return metered("prepare", token.turn, signal, () =>
										prepare(token.turn, repositories, pinned.config, signal, session),
									)
								}),
							)
							preparing = next.catch(() => undefined)
							return (await next) ?? INTERRUPTED
						}),
					storeRepositoryToken: (
						resourceId: string,
						token: string,
						replace: boolean,
					): Effect.Effect<void> =>
						Effect.gen(function* () {
							ensureTokensRewrapped()
							const stored = storage.kv.get<string>(tokenKey(resourceId)) !== undefined
							if (storage.kv.get(DISCARDED) !== true && (replace || !stored)) {
								storage.kv.put(
									tokenKey(resourceId),
									cipher.seal(token, repoTokenAad(sessionId, resourceId)),
								)
								yield* tokens.stored(resourceId)
							}
						}),
					configureStorage: (scope: WorkspaceStorageConfig): Effect.Effect<void> =>
						Effect.sync(() => {
							if (storage.kv.get(DISCARDED) !== true) {
								storage.kv.put(STORAGE_SCOPE, scope)
							}
						}),
					rewrapRepositoryTokens: (
						direction: CustodyRewrapDirection,
					): Effect.Effect<CustodyHolderSweep> =>
						Effect.sync(() =>
							storage.transactionSync(() => {
								const result = rewrapWorkspaceRepositoryTokens(
									storage.kv,
									sessionId,
									cipher,
									direction,
								)
								if (direction !== "open") {
									tokensRewrapped = true
								}
								return holderSweep(cipher, result)
							}),
						),
					discard: (discarded: string) =>
						Effect.gen(function* () {
							if (discarded !== sessionId) {
								return yield* Effect.die(
									new Error(`The workspace of ${sessionId} was asked to discard ${discarded}.`),
								)
							}
							storage.kv.put(DISCARDED, true)
							machineMounts.forget()
							fence.stop()
							yield* idle
								.cancel(SLEEP)
								.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
							yield* wakeCheck
								.cancel(CHECK_WAKES)
								.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
							yield* pendingSave
								.cancel(FINISH_SAVE)
								.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
							yield* Effect.promise(() => fence.drain())
							yield* Effect.promise(() => machine.settledSetup())
							yield* Effect.promise(async () => {
								await machine.shouldStayAwake()
								await machineUses.report()
							}).pipe(
								Effect.sandbox,
								Effect.retry({ times: 2, schedule: Schedule.exponential("1 second") }),
								Effect.timeout("1 minute"),
								Effect.catchCause((cause) =>
									Effect.logError("Machine time lost with its workspace", sessionId, cause),
								),
							)
							yield* usesReport
								.cancel(REPORT_MACHINE_USES)
								.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
							// The stored files do not wait for a machine whose runner may be offline.
							const removed = yield* Effect.promise(() =>
								machine.remove(() => {
									eraseStored(MACHINE_KEYS)
									return canReachMachine()
								}),
							)
							if (removed) {
								yield* Effect.logInfo("Machine removed", sessionId)
							}
							eraseStored([DISCARDED])
						}),
				}
			}).pipe(
				withObjectLogs(() => ({ session_id: state.raw.id.name })),
				Effect.provide(Cloudflare.DurableObjectCallbacks),
			),
	),
).pipe(Layer.provide(Cloudflare.R2.ReadWriteBucketBinding))
