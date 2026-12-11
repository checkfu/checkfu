import { toolResultFilePath } from "@checkfu/harnesses/workspace"
import { isToolResultFileName } from "./ToolResultFileName.ts"
import { SCRIPT_OUTPUT, WORKING_DIRECTORY } from "./WorkspacePolicy.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type { EnvironmentConfig } from "@checkfu/sdk/Schemas"
import type { PassthroughMount, Workspace } from "@cloudflare/computer"
import type { createPiTools } from "@cloudflare/computer/tools/pi-ai"
import { makeCallback } from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import { Connection } from "../Connection/Connection.do.ts"
import { CustodyCipher, rewrapCustodyValue } from "../Connection/CustodyCipher.ts"
import type { CustodyRewrapDirection, CustodyRewrapResult } from "../Connection/CustodyCipher.ts"
import { placedStub, placement } from "../Placement.ts"
import { SandboxError, Sandboxes, machineIdle } from "../Sandbox/Sandboxes.ts"
import { SelfHostedWorkFailed } from "../SelfHosted/SelfHostedPlatform.ts"
import { SelfHostedSandboxes } from "../SelfHosted/SelfHostedSandboxes.ts"
import { machineEnvironment, withMachineCredentials } from "./MachineCredentials.ts"
import type { MachineCredentialBinding } from "./MachineCredentials.ts"
import {
	createMachineEgress,
	createWorkspaceFetch,
	isAllowedHost,
	notAllowed,
	pinnedAllowedHosts,
} from "./MachineEgress.ts"
import { bindAlternateRelay } from "../Harness/AlternateHarness.ts"
import {
	GITHUB_HOST,
	cloneRepository,
	githubApiBaseUrl,
	githubBaseUrl,
	repositoryEnvironment,
	repositoryTokenGate,
	enforceRepositoryAccess,
	ownTokenRepository,
	withRepositoryCredentials,
} from "./Repositories.ts"
import { ApiWorker, bindApiAs } from "../Api.ts"
import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT, SKILL_MOUNT_ROOT } from "@checkfu/domain/Session"
import { makeArtifactMount, makeFilesMount } from "./ArtifactMount.ts"
import { makeSandboxMount, makeSandboxOutputFiles } from "./SandboxMount.ts"
import type { SessionArtifacts } from "./SessionArtifacts.ts"
import { makeSessionMemory } from "./SessionMemory.ts"
import type { PendingReceipts } from "./SessionMemory.ts"
import {
	makeSessionOutputs,
	makeStoredOutputFiles,
	SESSION_OUTPUTS_PATH,
} from "./SessionOutputs.ts"
import type { OutputBytes, OutputFiles, OutputRead, OutputsListing } from "./SessionOutputs.ts"
import { makeTurnFence } from "./WorkspaceFence.ts"
import type { FencedTurn, TurnToken, WorkspaceTaskId } from "./WorkspaceFence.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import { makeRepoWorkspaceDisk } from "./RepoWorkspaceDisk.ts"
import type { WorkspaceCheckpointStore } from "./RepoWorkspaceDisk.ts"
import { machineSetupOf } from "./MachineSetup.ts"
import { makeWorkspaceMachine } from "./WorkspaceMachine.ts"
import { copyMountedFile } from "./WorkspaceInput.ts"
import { pinWorkspaceEnvironment } from "./WorkspaceShapes.ts"
import type {
	RepositoryMount,
	WorkspaceEnvironment,
	WorkspacePreparation,
} from "./WorkspaceShapes.ts"
import { runNativeWorkspaceOperation } from "./NativeWorkspace.ts"
import type { NativeWorkspaceOperation, NativeWorkspaceOutcome } from "./NativeWorkspace.ts"
import {
	abortColocatedNativeStepInsideSandbox,
	executeColocatedNativeStep,
	hasMaterializedMounts,
	loadSessionMountPlan,
	makeSessionMemoryWriteBack,
	reattachColocatedNativeStep,
} from "./ColocatedNativeStep.ts"
import {
	decodePersistedMountState,
	encodePersistedMountState,
	materializeSandboxMounts,
	syncMemoryMountsBack,
} from "./MountMaterializer.ts"
import type { SandboxMountSnapshot } from "./MountMaterializer.ts"
import { NATIVE_HARNESS_STATE_DIR } from "./G2Bootstrap.ts"
import type { NativeStepRequest, NativeStepResult } from "@checkfu/harnesses/native-protocol"
import { canonicalSessionOf } from "@checkfu/harnesses/session-protocol"
import { purgeTables } from "./WorkspaceStorage.ts"
import {
	ARTIFACT_DATA_TOOL,
	ARTIFACT_TOOL,
	BASH_SECONDS,
	BASH_TOOL,
	COPY_FILE_TOOL,
	WORKSPACE_TOOL_OPTIONS,
	asLiteral,
	boundWorkspaceResult,
	decodeBashToolArguments,
	decodeCopyFileArguments,
} from "./WorkspaceTools.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "./WorkspaceTools.ts"
import { ARTIFACT_DATA_RESULTS_PATH } from "./SessionArtifactTool.ts"
import type { ToolResultFile } from "@checkfu/harnesses/workspace"
import { callSignal, throwIfCallStopped, withCallSignal } from "./CallSignal.ts"

const DISCARDED = "discarded"
const NEWEST_TURN = "newest-turn"

const initializeWorkspace = async (fs: Workspace["fs"]): Promise<void> => {
	await fs.stat(WORKING_DIRECTORY).catch(async (error: unknown) => {
		if (!Predicate.hasProperty(error, "code") || error.code !== "ENOENT") {
			throw error
		}
		await fs.mkdir(WORKING_DIRECTORY, { recursive: true })
	})
}

const isScriptOutputPath = (path: string): boolean =>
	path.startsWith(`${SCRIPT_OUTPUT.directory}/`) && !path.split("/").includes("..")
const hasWritableMemory = (snapshot: SandboxMountSnapshot | undefined): boolean =>
	snapshot?.memoryStores.some((store) => store.access === "read_write") === true
const ENVIRONMENT_CONFIG = "environment-config"
const MACHINE_CREDENTIALS = "machine-credentials"
const COLOCATED_CONTROL_TOKEN = "colocated-native-control-token"
const ACTIVE_RELAY_CONVERSATION = "active-relay-conversation"
const MOUNT_STATE = "mount-state"
const COLOCATED_NATIVE_TASK_BASE = 200_000
const SLEEP = "sleep"
const MEMORY_ROOT = "/mnt/memory"
const MEMORY_RECEIPTS = "memory-receipts"
const TOKEN_PREFIX = "token:"
const tokenKey = (resourceId: string) => `${TOKEN_PREFIX}${resourceId}`
const repoTokenAad = (sessionId: string, resourceId: string) =>
	`repo_token:${sessionId}:${resourceId}`
const REPOSITORIES = "repositories"

const INTERRUPTED: WorkspacePreparation = { ok: false, interrupted: true }

export interface WorkspaceKvStore {
	readonly get: <A>(key: string) => A | undefined
	readonly put: (key: string, value: unknown) => void
	readonly delete: (key: string) => boolean | void
}

export const readActiveRelayConversation = (sessionId: string, kv: WorkspaceKvStore): string => {
	const stored = kv.get<string>(ACTIVE_RELAY_CONVERSATION)
	return stored !== undefined && canonicalSessionOf(stored) === sessionId ? stored : sessionId
}

export const writeActiveRelayConversation = (
	sessionId: string,
	kv: WorkspaceKvStore,
	conversation: string | undefined,
): void => {
	if (conversation === undefined || canonicalSessionOf(conversation) !== sessionId) {
		return
	}
	if (kv.get<string>(ACTIVE_RELAY_CONVERSATION) !== conversation) {
		kv.put(ACTIVE_RELAY_CONVERSATION, conversation)
	}
}

export const readPersistedMountState = (kv: WorkspaceKvStore) =>
	decodePersistedMountState(kv.get<unknown>(MOUNT_STATE))

export const writePersistedMountState = (
	kv: WorkspaceKvStore,
	materialized: boolean,
	snapshot: SandboxMountSnapshot | undefined,
): void => {
	if (!materialized && (snapshot === undefined || snapshot.memoryStores.length === 0)) {
		kv.delete(MOUNT_STATE)
		return
	}
	kv.put(MOUNT_STATE, encodePersistedMountState(materialized, snapshot))
}

export const clearPersistedMountState = (kv: WorkspaceKvStore): void => {
	kv.delete(MOUNT_STATE)
}

const memoryAccessDenied = (rel: string): Error =>
	Object.assign(new Error(`Permission denied: ${MEMORY_ROOT}/${rel}`), { code: "EACCES" })

const parseMemoryMountPath = (rel: string) => {
	const normalized = rel.replace(/^\/+/u, "")
	const slash = normalized.indexOf("/")
	return {
		normalized,
		storeName: slash === -1 ? normalized : normalized.slice(0, slash),
		isStoreRoot: slash === -1,
	}
}

export const guardNativeMemoryMount = (
	mount: PassthroughMount,
	snapshot: () => SandboxMountSnapshot | undefined,
): PassthroughMount => {
	const isWritableStore = (storeName: string): boolean =>
		storeName !== "" &&
		snapshot()?.memoryStores.some(
			(store) => store.name === storeName && store.access === "read_write",
		) === true
	const assertWritableFile = (rel: string): void => {
		const { storeName, isStoreRoot } = parseMemoryMountPath(rel)
		if (isStoreRoot || !isWritableStore(storeName)) {
			throw memoryAccessDenied(rel)
		}
	}
	return {
		...mount,
		writeFile: async (rel, body, options) => {
			assertWritableFile(rel)
			return mount.writeFile?.(rel, body, options)
		},
		mkdir: async (rel, options) => {
			const { normalized, storeName, isStoreRoot } = parseMemoryMountPath(rel)
			if (normalized === "" || !isWritableStore(storeName)) {
				throw memoryAccessDenied(rel)
			}
			if (isStoreRoot) {
				if (options.recursive === true) {
					return
				}
				throw memoryAccessDenied(rel)
			}
			return mount.mkdir?.(rel, options)
		},
		rm: async (rel, options) => {
			assertWritableFile(rel)
			return mount.rm?.(rel, options)
		},
		rename: async (from, to, options) => {
			assertWritableFile(from)
			assertWritableFile(to)
			return mount.rename?.(from, to, options)
		},
		chmod: async (rel, mode, options) => {
			assertWritableFile(rel)
			return mount.chmod?.(rel, mode, options)
		},
	}
}

type WorkspaceFenceResult =
	| { readonly kind: "tool"; readonly value: WorkspaceToolResult }
	| { readonly kind: "native-op"; readonly value: NativeWorkspaceOutcome }
	| { readonly kind: "native-step"; readonly value: NativeStepResult | null }
	| { readonly kind: "native-reattach"; readonly value: NativeStepResult | "missing" | null }

const failed = (text: string): WorkspaceToolResult => ({
	content: [{ type: "text", text }],
	isError: true,
})

interface Files {
	readonly fs: Workspace["fs"]
	readonly tools: ReturnType<typeof createPiTools>
	readonly outputs: ReturnType<typeof makeSessionOutputs>
	readonly capture: (root: string, signal: AbortSignal) => OutputFiles
}

type WritableFiles = Pick<Workspace["fs"], "mkdir" | "writeFile">

export const writeFileIn = async (
	fs: WritableFiles,
	path: string,
	content: string | Uint8Array,
): Promise<void> => {
	throwIfCallStopped()
	await fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true })
	throwIfCallStopped()
	await fs.writeFile(path, content)
}

export const artifactDataResultWriter =
	(
		signal: AbortSignal,
		withFiles: (write: (fs: WritableFiles) => Promise<string>) => Promise<string>,
	) =>
	(text: string): Promise<string> =>
		withCallSignal(signal, () =>
			withFiles(async (fs) => {
				const path = `${ARTIFACT_DATA_RESULTS_PATH}/${crypto.randomUUID()}.json`
				await writeFileIn(fs, path, text)
				return path
			}),
		)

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
	readonly runTool: (
		call: WorkspaceToolCall,
		token: TurnToken,
		taskId: number,
	) => Effect.Effect<WorkspaceToolResult>
	readonly nativeWorkspace: (
		op: NativeWorkspaceOperation,
		token: TurnToken,
		taskId: number,
	) => Effect.Effect<NativeWorkspaceOutcome | null>
	readonly runColocatedNativeStep: (
		step: NativeStepRequest,
		token: TurnToken,
		receiptToken?: string,
		conversation?: string,
		stepId?: string,
	) => Effect.Effect<NativeStepResult | null>
	readonly reattachColocatedNativeStep: (
		stepId: string,
		token: TurnToken,
		conversation?: string,
	) => Effect.Effect<NativeStepResult | "missing" | null>
	readonly abortColocatedNativeStep: (stepId: string, token: TurnToken) => Effect.Effect<void>
	readonly stopTask: (token: TurnToken, taskId: WorkspaceTaskId) => Effect.Effect<void>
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
	readonly prepare: (
		token: TurnToken,
		repositories: ReadonlyArray<RepositoryMount>,
		config: EnvironmentConfig | null,
		environmentId: string,
	) => Effect.Effect<WorkspacePreparation>
	readonly storeRepositoryToken: (
		resourceId: string,
		token: string,
		replace: boolean,
	) => Effect.Effect<void>
	readonly rewrapRepositoryTokens: (
		direction: CustodyRewrapDirection,
	) => Effect.Effect<CustodyRewrapResult>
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
		Effect.all({
			state: Cloudflare.DurableObjectState,
			cloud: Sandboxes,
			selfHosted: Effect.serviceOption(SelfHostedSandboxes),
			idleAfter: Effect.orDie(machineIdle),
			baseUrl: githubBaseUrl,
			apiBaseUrl: githubApiBaseUrl,
			api: bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker)),
			relay: bindAlternateRelay,
			connections: Connection,
			cipher: CustodyCipher,
			where: Effect.orDie(placement),
			services: Effect.context<never>(),
		}),
		({
			state,
			cloud,
			selfHosted,
			idleAfter,
			baseUrl,
			apiBaseUrl,
			api,
			relay,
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
				const memory = makeSessionMemory(
					{
						mounts: () => call(api.memoryMounts(sessionId)),
						list: (name, after) => call(api.memoryList(sessionId, name, after)),
						stat: (name, path) => call(api.memoryStat(sessionId, name, path)),
						read: (name, path) => call(api.memoryRead(sessionId, name, path)),
						readRange: (name, path, range) =>
							call(api.memoryReadRange(sessionId, name, path, range)),
						write: (name, path, content, exclusive) =>
							call(api.memoryWrite(sessionId, name, path, content, exclusive)),
						replace: (name, path, content, expected) =>
							call(api.memoryReplace(sessionId, name, path, content, expected)),
						remove: (name, path, expected) =>
							call(api.memoryRemove(sessionId, name, path, expected)),
					},
					{
						get: () => storage.kv.get<PendingReceipts>(MEMORY_RECEIPTS),
						put: (pending) => storage.kv.put(MEMORY_RECEIPTS, pending),
					},
				)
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
					return selfHosted.value(pinned.environment_id, {
						store: (bytes) => bodyCall(() => call(api.storeWorkBody(bytes))),
						take: (fileId) => bodyCall(() => call(api.takeWorkBody(fileId))),
						drop: (fileId) => bodyCall(() => call(api.dropWorkBody(fileId))),
					})
				})
				const sandboxes: Sandboxes["Service"] = {
					open: (key) => Effect.flatMap(machines, (chosen) => chosen.open(key)),
					remove: (key) => Effect.flatMap(machines, (chosen) => chosen.remove(key)),
				}
				const allowedHosts = (): ReadonlyArray<string> | null =>
					pinnedAllowedHosts(preparedEnvironment())
				const colocatedControlToken = (): string => {
					const existing = storage.kv.get<string>(COLOCATED_CONTROL_TOKEN)
					if (existing !== undefined) {
						return existing
					}
					const generated = crypto.randomUUID()
					storage.kv.put(COLOCATED_CONTROL_TOKEN, generated)
					return generated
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
				const vaultConnection = placedStub(connections, where)
				const open = async () => {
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
					let overNativeMemory: Files | undefined
					const makeSharedFiles = (includeNativeMemory: boolean): Files => {
						const over = new Workspace({
							storage,
							mounts: {
								...mounts(PASSTHROUGH_WALK_LIMIT),
								...(includeNativeMemory
									? {
											[MEMORY_ROOT]: guardNativeMemoryMount(
												makeSandboxMount(MEMORY_ROOT, machine.inMachine),
												() => readPersistedMountState(storage.kv).snapshot,
											),
										}
									: {}),
								[WORKING_DIRECTORY]: makeSandboxMount(WORKING_DIRECTORY, machine.inMachine),
								[SESSION_OUTPUTS_PATH]: makeSandboxMount(SESSION_OUTPUTS_PATH, machine.inMachine),
							},
						})
						return {
							capture: (root, signal) =>
								makeSandboxOutputFiles(root, (operation) => machine.inMachine(operation, signal)),
							fs: over.fs,
							tools: createPiTools({ ...WORKSPACE_TOOL_OPTIONS, workspace: { fs: over.fs } }),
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
							tools: createPiTools({ ...WORKSPACE_TOOL_OPTIONS, workspace: { fs } }),
							outputs: makeSessionOutputs(makeStoredOutputFiles(local)),
							capture: (root: string) => makeStoredOutputFiles(local, root),
						},
						shared: (): Files => (overMachine ??= makeSharedFiles(false)),
						sharedWithNativeMemory: (): Files => (overNativeMemory ??= makeSharedFiles(true)),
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
				const hasRepoToken = (id: string): boolean => storage.kv.get(tokenKey(id)) !== undefined
				const sandboxEnvironment = (): Readonly<Record<string, string>> =>
					repositoryEnvironment(mounted(), hasRepoToken, machineEnvironment(machineCredentials()))
				const machine = makeWorkspaceMachine({
					sandboxes,
					key: sessionId,
					store: {
						get: (key) => storage.kv.get(key),
						put: (key, value) => storage.kv.put(key, value),
						delete: (key) => {
							storage.kv.delete(key)
						},
					},
					disk: {
						read: () => disk().read(),
						replace: (archive) => disk().replace(archive),
					},
					directory: WORKING_DIRECTORY,
					extraDirectories: [SESSION_OUTPUTS_PATH, NATIVE_HARNESS_STATE_DIR],
					stored: {
						readdir: async (path) => (await workspace()).fs.readdir(path),
						lstat: async (path) => (await workspace()).fs.lstat(path),
						readlink: async (path) => (await workspace()).fs.readlink(path),
						readFile: async (path) => (await workspace()).fs.readFile(path),
					},
					settled: async () => {
						await Promise.allSettled(stored)
					},
					touched: () => {
						fork(stayAwake)
					},
					setup: () => machineSetupOf(environmentConfig()),
					environment: sandboxEnvironment,
					onEvent: ({ level, event, fields }) => {
						fork(
							(level === "warning" ? Effect.logWarning(event) : Effect.logInfo(event)).pipe(
								Effect.annotateLogs(fields),
							),
						)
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
											Effect.map((response) => HttpServerResponse.toWeb(response)),
											Effect.orDie,
										),
								)
							},
							fetch: withRepositoryCredentials({
								repositories: mounted,
								token: (resourceId) => {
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
				const workspaceFetch = createWorkspaceFetch({
					sessionId,
					egress,
					relay,
					defaultConversation: () => readActiveRelayConversation(sessionId, storage.kv),
				})
				const fence = makeTurnFence<WorkspaceFenceResult>({
					get: () => storage.kv.get<FencedTurn>(NEWEST_TURN),
					put: (fenced) => storage.kv.put(NEWEST_TURN, fenced),
				})

				const prepare = async (
					repositories: ReadonlyArray<RepositoryMount>,
					config: EnvironmentConfig | null,
					signal: AbortSignal,
				): Promise<WorkspacePreparation> => {
					const binding = await refreshMachineCredentials(signal)
					if (binding === null) {
						return signal.aborted ? INTERRUPTED : { ok: false, credentials_unavailable: true }
					}
					if (signal.aborted) {
						return INTERRUPTED
					}
					storage.kv.put(REPOSITORIES, repositories)
					for (const repository of repositories) {
						if (signal.aborted) {
							return INTERRUPTED
						}
						if (repository.requires_token && isAllowedHost(allowedHosts(), GITHUB_HOST)) {
							const ready = await runPromise(tokens.awaitToken(repository.id), {
								signal,
							}).catch((error: unknown) => {
								if (signal.aborted) {
									return false
								}
								throw error
							})
							if (!ready) {
								return signal.aborted
									? INTERRUPTED
									: {
											ok: false,
											resource_id: repository.id,
											message: "Repository token was not stored.",
										}
							}
						}
						await initializeWorkspace((await workspace()).fs)
						// Let the caller retry a sandbox failure before a clone result is available.
						const cloned = await cloneRepository(machine, repository, signal).catch(
							(error: unknown) => {
								if (signal.aborted) {
									return null
								}
								throw error
							},
						)
						if (cloned === null || signal.aborted) {
							return INTERRUPTED
						}
						if (cloned.isError) {
							return {
								ok: false,
								resource_id: repository.id,
								message: isAllowedHost(allowedHosts(), GITHUB_HOST)
									? cloned.content.map((part) => (part.type === "text" ? part.text : "")).join("")
									: notAllowed(GITHUB_HOST),
							}
						}
					}
					if (repositories.length > 0) {
						await machine.setUp(signal)
					}
					return signal.aborted
						? INTERRUPTED
						: {
								ok: true,
								machine_credentials: binding,
								environment_config: config,
							}
				}
				let preparing: Promise<unknown> = Promise.resolve()
				let activeNativeStepCount = 0
				const prepareMachineMounts = async (
					signal?: AbortSignal,
				): Promise<SandboxMountSnapshot | undefined> => {
					if (activeNativeStepCount > 0) {
						return undefined
					}
					const plan = await runPromise(
						loadSessionMountPlan(artifacts, memory),
						signal === undefined ? undefined : { signal },
					)
					const hasAny = hasMaterializedMounts(plan)
					const currentState = readPersistedMountState(storage.kv)
					if (!hasAny && !currentState.materialized) {
						return undefined
					}
					await machine.setUp(signal)
					if (signal?.aborted === true) {
						return undefined
					}
					const snapshot = await machine.inMachine(
						(sandbox) =>
							materializeSandboxMounts(sandbox, {
								...plan,
								...(currentState.materialized ? { cleanMissing: true } : {}),
							}),
						signal,
						{ internal: true },
					)
					writePersistedMountState(storage.kv, hasAny, snapshot)
					return snapshot
				}
				const syncActiveMemoryMounts = async (
					snapshot: SandboxMountSnapshot | undefined,
					signal?: AbortSignal,
				): Promise<void> => {
					if (
						activeNativeStepCount > 0 ||
						snapshot === undefined ||
						!hasWritableMemory(snapshot) ||
						!machine.engaged()
					) {
						return
					}
					const report = await machine.inMachine(
						(sandbox) =>
							syncMemoryMountsBack(sandbox, snapshot, makeSessionMemoryWriteBack(memory)),
						signal,
						{ internal: true },
					)
					const currentState = readPersistedMountState(storage.kv)
					writePersistedMountState(storage.kv, currentState.materialized, report.nextSnapshot)
				}

				const runBash = async (
					input: unknown,
					signal: AbortSignal,
				): Promise<WorkspaceToolResult> => {
					const decoded = decodeBashToolArguments(input)
					if (Option.isNone(decoded)) {
						return failed(
							"bash takes `command`, and optionally `cwd`, a path, and `timeout`, whole seconds up to 600.",
						)
					}
					let snapshot: SandboxMountSnapshot | undefined
					try {
						snapshot = await prepareMachineMounts(signal)
						const result = await machine.command(
							["bash", "-c", decoded.value.command],
							{
								cwd: decoded.value.cwd ?? WORKING_DIRECTORY,
								seconds: decoded.value.timeout ?? BASH_SECONDS,
							},
							signal,
						)
						await syncActiveMemoryMounts(snapshot, signal)
						return result
					} catch (error) {
						if (snapshot !== undefined && !signal.aborted) {
							await syncActiveMemoryMounts(snapshot).catch(() => undefined)
						}
						return failed(messageOf(error))
					}
				}

				let wasInMachine = false
				const onActive = async <A>(work: (on: Files) => Promise<A>): Promise<A> => {
					const inMachine = machine.engaged()
					if (wasInMachine && !inMachine) {
						opened = undefined
					}
					wasInMachine = inMachine
					const files = await workspace()
					if (!inMachine) {
						return onStored(() => work(files.local))
					}
					const useNativeMemory =
						activeNativeStepCount > 0 &&
						(readPersistedMountState(storage.kv).snapshot?.memoryStores.length ?? 0) > 0
					return work(useNativeMemory ? files.sharedWithNativeMemory() : files.shared())
				}

				const saveFiles = (
					token: TurnToken,
					taskId: WorkspaceTaskId,
					write: (fs: WritableFiles) => Promise<void>,
				) =>
					Effect.promise(async (interrupted) => {
						const ended = "This turn has ended; the workspace no longer accepts its calls."
						if (storage.kv.get(DISCARDED) === true) {
							return "The session has ended and its workspace was discarded."
						}
						const written = await fence.runTask(
							token,
							taskId,
							interrupted,
							async (signal, turn) => {
								try {
									await withCallSignal(signal, () => onActive((on) => write(on.fs)), turn)
									return { kind: "tool", value: { content: [], isError: false } }
								} catch (error) {
									if (signal.aborted) {
										return { kind: "tool", value: failed(ended) }
									}
									throw error
								}
							},
						)
						return written?.kind === "tool" && written.value.isError === false ? undefined : ended
					})

				const askApi = call

				const answer = async (
					call: WorkspaceToolCall,
					signal: AbortSignal,
					turn: number,
					taskId: number,
				): Promise<WorkspaceToolResult> => {
					if (call.name === BASH_TOOL.name) {
						return runBash(call.arguments, signal)
					}
					if (call.name === COPY_FILE_TOOL.name) {
						const copy = decodeCopyFileArguments(call.arguments)
						if (Option.isNone(copy)) {
							return failed("Provide source and destination paths for copy_file.")
						}
						try {
							await onActive((on) => copyMountedFile(on.fs, copy.value, signal))
							return {
								content: [{ type: "text", text: `Copied to ${copy.value.path}.` }],
								isError: false,
							}
						} catch (error) {
							return failed(messageOf(error))
						}
					}
					const args = call.arguments
					if (
						call.name === "read" &&
						Predicate.hasProperty(args, "path") &&
						typeof args.path === "string" &&
						args.path.startsWith(`${ARTIFACT_DATA_RESULTS_PATH}/`) &&
						!args.path.slice(ARTIFACT_DATA_RESULTS_PATH.length + 1).includes("/")
					) {
						const { path } = args
						const offset = Predicate.hasProperty(args, "byteOffset") ? args.byteOffset : undefined
						const { readArtifactDataResult } = await import("./ArtifactDataTool.ts")
						return onActive((on) =>
							readArtifactDataResult(offset, (byteOffset, byteLength) =>
								on.fs.readFile(path, { byteOffset, byteLength }),
							),
						)
					}
					if (call.name === ARTIFACT_DATA_TOOL.name) {
						const { artifactData } = await import("./ArtifactDataTool.ts")
						return artifactData(call.arguments, {
							ask: (name, request) =>
								askApi(api.sessionArtifactData(sessionId, turn, name, request), { signal }),
							defaultKey: `workspace:${sessionId}:${turn}:${taskId}`,
							writeResult: artifactDataResultWriter(signal, (write) =>
								onActive((on) => write(on.fs)),
							),
						})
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
					return withCallSignal(signal, () =>
						onActive((on) => on.tools.execute(asLiteral(call), { abortSignal: signal })),
					)
				}

				const runtime = yield* RuntimeContext
				const stayAwake: Effect.Effect<void> = Effect.suspend(() =>
					idle
						.schedule(SLEEP, { after: idleAfter, payload: null })
						.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie),
				)
				const idle = yield* makeCallback(SLEEP, (_: null) =>
					Effect.suspend(() =>
						machine.busy()
							? stayAwake
							: Effect.promise(async () => {
									await syncActiveMemoryMounts(readPersistedMountState(storage.kv).snapshot).catch(
										(error: unknown) => {
											void runPromise(
												Effect.logWarning(
													"Memory mount sync failed before sleep",
													sessionId,
													error,
												),
											)
										},
									)
									const slept = await machine.sleep()
									if (slept) {
										clearPersistedMountState(storage.kv)
									}
									return slept
								}).pipe(
									Effect.flatMap((slept) =>
										slept ? Effect.logInfo("Machine asleep", sessionId) : Effect.void,
									),
									Effect.catchCause((cause) =>
										Effect.andThen(
											Effect.logError("Machine not put to sleep", sessionId, cause),
											stayAwake,
										),
									),
								),
					),
				)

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
						}),
					checkpoint: (token: TurnToken) =>
						Effect.promise(async () => {
							if (storage.kv.get(DISCARDED) !== true) {
								await fence.run(token, async (signal) => {
									await machine.settledSetup()
									if (!signal.aborted) {
										const bounded = new AbortController()
										const onAbort = () => bounded.abort(signal.reason)
										signal.addEventListener("abort", onAbort, { once: true })
										const timer = setTimeout(
											() => bounded.abort(new Error("Workspace checkpoint timed out.")),
											5000,
										)
										try {
											await syncActiveMemoryMounts(
												readPersistedMountState(storage.kv).snapshot,
												bounded.signal,
											).catch((error: unknown) => {
												if (!bounded.signal.aborted) {
													void runPromise(
														Effect.logWarning(
															"Memory mount sync failed at checkpoint",
															sessionId,
															error,
														),
													)
												}
											})
											await machine.checkpoint(bounded.signal)
										} catch (error: unknown) {
											if (!bounded.signal.aborted) {
												throw error
											}
										} finally {
											clearTimeout(timer)
											signal.removeEventListener("abort", onAbort)
										}
									}
								})
							}
						}),
					runTool: (call: WorkspaceToolCall, token: TurnToken, taskId: number) =>
						Effect.promise(async (interrupted) => {
							if (storage.kv.get(DISCARDED) === true) {
								return failed("The session has ended and its workspace was discarded.")
							}
							const ended = await fence.runTask(token, taskId, interrupted, (signal, turn) =>
								withCallSignal(
									signal,
									async () => {
										await initializeWorkspace((await workspace()).fs)
										const { content, isError } = await answer(call, signal, token.turn, taskId)
										return {
											kind: "tool",
											value: boundWorkspaceResult(call.name, { content, isError }),
										}
									},
									turn,
								),
							)
							return ended?.kind === "tool"
								? ended.value
								: failed("This turn has ended; the workspace no longer accepts its calls.")
						}),
					nativeWorkspace: (
						op: NativeWorkspaceOperation,
						token: TurnToken,
						taskId: number,
					): Effect.Effect<NativeWorkspaceOutcome | null> =>
						Effect.promise(async (interrupted) => {
							if (storage.kv.get(DISCARDED) === true) {
								return null
							}
							const execute = async (signal: AbortSignal) => {
								await initializeWorkspace((await workspace()).fs)
								return runNativeWorkspaceOperation(
									op,
									{
										onActive: (work) => onActive((on) => work(on.fs)),
										runCommand: async (argv, settings, cmdSignal) => {
											let snapshot: SandboxMountSnapshot | undefined
											try {
												snapshot = await prepareMachineMounts(cmdSignal)
												const result = await machine.command(argv, settings, cmdSignal)
												await syncActiveMemoryMounts(snapshot, cmdSignal)
												return result
											} catch (error) {
												if (snapshot !== undefined && !cmdSignal.aborted) {
													await syncActiveMemoryMounts(snapshot).catch(() => undefined)
												}
												throw error
											}
										},
										egress,
									},
									signal,
								)
							}
							const ran = await fence.runTask(token, taskId, interrupted, (signal, turn) =>
								withCallSignal(
									signal,
									async () => ({
										kind: "native-op" as const,
										value: await execute(signal),
									}),
									turn,
								),
							)
							if (ran?.kind === "native-op") {
								return ran.value
							}
							if (!interrupted.aborted && (op.op === "listSkills" || op.op === "getSkill")) {
								return withCallSignal(interrupted, () => execute(interrupted))
							}
							return null
						}),
					runColocatedNativeStep: (
						step: NativeStepRequest,
						token: TurnToken,
						receiptToken?: string,
						conversation?: string,
						stepId?: string,
					): Effect.Effect<NativeStepResult | null> =>
						Effect.promise(async (interrupted) => {
							if (storage.kv.get(DISCARDED) === true) {
								return null
							}
							writeActiveRelayConversation(sessionId, storage.kv, conversation)
							const taskId: WorkspaceTaskId =
								stepId === undefined
									? COLOCATED_NATIVE_TASK_BASE + step.turn * 1000 + step.results.length + 1
									: `native-step:${stepId}`
							const ran = await fence.runTask(
								token,
								taskId,
								interrupted,
								(signal, turn) =>
									withCallSignal(
										signal,
										async () => {
											await initializeWorkspace((await workspace()).fs)
											await machine.setUp(signal)
											if (signal.aborted) {
												return { kind: "native-step" as const, value: null }
											}
											activeNativeStepCount += 1
											try {
												const execution = await machine.inMachine(
													(sandbox) =>
														executeColocatedNativeStep({
															sandbox,
															step,
															allowWebSearch: allowedHosts() === null,
															artifacts,
															memory,
															controlToken: colocatedControlToken(),
															env: sandboxEnvironment(),
															onSnapshot: (snapshot) => {
																writePersistedMountState(storage.kv, true, snapshot)
															},
															...(receiptToken === undefined ? {} : { receiptToken }),
															...(stepId === undefined ? {} : { stepId }),
														}),
													signal,
													{ internal: true },
												)
												writePersistedMountState(
													storage.kv,
													true,
													execution.memorySync.nextSnapshot,
												)
												return { kind: "native-step" as const, value: execution.result }
											} finally {
												activeNativeStepCount -= 1
											}
										},
										turn,
									),
								{ detachOnCallerAbort: true },
							)
							return ran?.kind === "native-step" ? ran.value : null
						}),
					reattachColocatedNativeStep: (
						stepId: string,
						token: TurnToken,
						conversation?: string,
					): Effect.Effect<NativeStepResult | "missing" | null> =>
						Effect.promise(async (interrupted) => {
							if (storage.kv.get(DISCARDED) === true) {
								return null
							}
							writeActiveRelayConversation(sessionId, storage.kv, conversation)
							const taskId: WorkspaceTaskId = `native-step:${stepId}`
							const joined = await fence.joinTask(token, taskId, interrupted, {
								detachOnCallerAbort: true,
							})
							if (joined.joined) {
								if (joined.value?.kind === "native-step") {
									return joined.value.value
								}
								if (joined.value?.kind === "native-reattach") {
									return joined.value.value
								}
								return null
							}
							const ran = await fence.runTask(
								token,
								taskId,
								interrupted,
								(signal, turn) =>
									withCallSignal(
										signal,
										async () => {
											if (signal.aborted) {
												return { kind: "native-reattach" as const, value: null }
											}
											activeNativeStepCount += 1
											try {
												const persisted = readPersistedMountState(storage.kv)
												const probe = await machine.inRunningMachine(
													(sandbox) =>
														reattachColocatedNativeStep({
															sandbox,
															stepId,
															memory,
															controlToken: colocatedControlToken(),
															...(persisted.snapshot === undefined
																? {}
																: { snapshot: persisted.snapshot }),
															onSnapshot: (snapshot) => {
																writePersistedMountState(
																	storage.kv,
																	persisted.materialized,
																	snapshot,
																)
															},
														}),
													signal,
												)
												if (!probe.running || probe.value.status === "missing") {
													return { kind: "native-reattach" as const, value: "missing" as const }
												}
												return { kind: "native-reattach" as const, value: probe.value.result }
											} finally {
												activeNativeStepCount -= 1
											}
										},
										turn,
									),
								{ detachOnCallerAbort: true },
							)
							if (ran?.kind === "native-reattach") {
								return ran.value
							}
							if (ran?.kind === "native-step") {
								return ran.value
							}
							return null
						}),
					abortColocatedNativeStep: (stepId: string, token: TurnToken): Effect.Effect<void> =>
						Effect.promise(async () => {
							await fence.stopTask(token, `native-step:${stepId}`)
							await machine
								.inRunningMachine((sandbox) =>
									abortColocatedNativeStepInsideSandbox(sandbox, colocatedControlToken(), {
										stepId,
									}),
								)
								.catch(() => undefined)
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
						}).pipe(Effect.map((error) => error === undefined)),
					listOutputs: (turn: number): Effect.Effect<OutputsListing | null> =>
						Effect.promise(async () =>
							storage.kv.get(DISCARDED) === true
								? { ok: true, files: [], skipped: [] }
								: ((await fence.run({ turn }, (signal) =>
										withCallSignal(signal, () => onActive((on) => on.outputs.list()), signal),
									)) ?? null),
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
					prepare: (
						token: TurnToken,
						repositories: ReadonlyArray<RepositoryMount>,
						config: EnvironmentConfig | null,
						environmentId: string,
					): Effect.Effect<WorkspacePreparation> =>
						Effect.promise(async () => {
							if (storage.kv.get(DISCARDED) === true || !(await fence.enter(token))) {
								return INTERRUPTED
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
									return prepare(repositories, pinned.config, signal)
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
							const stored = storage.kv.get<string>(tokenKey(resourceId)) !== undefined
							if (storage.kv.get(DISCARDED) !== true && (replace || !stored)) {
								storage.kv.put(
									tokenKey(resourceId),
									cipher.seal(token, repoTokenAad(sessionId, resourceId)),
								)
								yield* tokens.stored(resourceId)
							}
						}),
					rewrapRepositoryTokens: (
						direction: CustodyRewrapDirection,
					): Effect.Effect<CustodyRewrapResult> =>
						Effect.sync(() =>
							storage.transactionSync(() => {
								if (storage.kv.get(DISCARDED) === true) {
									return { updated: 0, skipped: 0, locked: 0 }
								}
								let updated = 0
								let skipped = 0
								let lockedCount = 0
								for (const [key, value] of storage.kv.list<unknown>({ prefix: TOKEN_PREFIX })) {
									if (typeof value !== "string") {
										continue
									}
									const resourceId = key.slice(TOKEN_PREFIX.length)
									const next = rewrapCustodyValue(
										cipher,
										value,
										repoTokenAad(sessionId, resourceId),
										direction,
									)
									if (next.status === "updated") {
										storage.kv.put(key, next.value)
										updated += 1
									} else if (next.status === "locked") {
										lockedCount += 1
									} else {
										skipped += 1
									}
								}
								return { updated, skipped, locked: lockedCount }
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
							clearPersistedMountState(storage.kv)
							fence.stop()
							yield* idle
								.cancel(SLEEP)
								.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
							yield* Effect.promise(() => fence.drain())
							yield* Effect.promise(() => machine.settledSetup())
							if (yield* Effect.promise(() => machine.remove())) {
								yield* Effect.logInfo("Machine removed", sessionId)
							}
							storage.transactionSync(() => {
								purgeTables({ exec: (query) => storage.sql.exec(query) })
								for (const [key] of storage.kv.list()) {
									if (key !== DISCARDED) {
										storage.kv.delete(key)
									}
								}
							})
						}),
				}
			}).pipe(Effect.provide(Cloudflare.DurableObjectCallbacks)),
	),
)
