import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT, SKILL_MOUNT_ROOT } from "@checkfu/domain/Session"
import {
	NATIVE_ANTIGRAVITY_LAZY_HEADER,
	NATIVE_HARNESS_PORT,
	NATIVE_STEP_PROTOCOL,
	NATIVE_STEP_RECEIPT_HEADER,
	NativeStepWireResult,
	toolDeclarationsExceedBudget,
} from "@checkfu/harnesses/native-protocol"
import type { NativeStepRequest, NativeStepResult } from "@checkfu/harnesses/native-protocol"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { SANDBOX_TURN_TIMEOUT_MS, SandboxError } from "../Sandbox/Sandboxes.ts"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"
import {
	AGENT_UNIX_USER,
	G2_WORKSPACE_DIR,
	HARNESS_HOME_DIR,
	HARNESS_SOCKET_DIR,
	HARNESS_UNIX_USER,
	NATIVE_HARNESS_STATE_DIR,
} from "./G2Bootstrap.ts"
import type { G2NativeHarness, G2SkillSource } from "./G2Bootstrap.ts"
import { SESSION_OUTPUTS_PATH } from "./SessionOutputs.ts"
import { DEFAULT_GIT_IDENTITY } from "./WorkspacePolicy.ts"
import { materializeSandboxMounts, syncMemoryMountsBack } from "./MountMaterializer.ts"
import type {
	MaterializedFile,
	MaterializedMemoryStore,
	MaterializedMountEntry,
	MemorySyncReport,
	MemoryWriteBackPort,
	SandboxMountPlanInput,
	SandboxMountSnapshot,
} from "./MountMaterializer.ts"
import type { SessionArtifacts } from "./SessionArtifacts.ts"
import type { SessionMemory } from "./SessionMemory.ts"

const READ_CHUNK_BYTES = 256 * 1024
const textDecoder = new TextDecoder()
const decodeWireResult = Schema.decodeUnknownSync(Schema.fromJsonString(NativeStepWireResult), {
	onExcessProperty: "error",
})

const toMountRelativePath = (memoryPath: string): string =>
	memoryPath.startsWith("/") ? memoryPath.slice(1) : memoryPath

const toCanonicalMemoryPath = (relativePath: string): string =>
	relativePath.startsWith("/") ? relativePath : `/${relativePath}`

const readAllArtifactBytes = async (
	artifacts: SessionArtifacts,
	mountPath: string,
	filePath: string,
	size: number,
): Promise<Uint8Array> => {
	const result = new Uint8Array(size)
	let offset = 0
	while (offset < size) {
		const length = Math.min(READ_CHUNK_BYTES, size - offset)
		const chunk = await artifacts.read(mountPath, filePath, offset, length)
		if (chunk === null) {
			throw new Error(`Mounted file ${mountPath}/${filePath} is no longer available.`)
		}
		result.set(chunk, offset)
		offset += chunk.byteLength
		if (chunk.byteLength === 0) {
			break
		}
	}
	return result.subarray(0, offset)
}

export const hasMaterializedMounts = (plan: SandboxMountPlanInput): boolean =>
	(plan.skills?.length ?? 0) > 0 ||
	(plan.uploads?.length ?? 0) > 0 ||
	(plan.artifacts?.length ?? 0) > 0 ||
	(plan.memoryStores?.length ?? 0) > 0

export const loadSessionMountPlan = (
	artifacts: SessionArtifacts,
	memory: SessionMemory,
	harness?: G2NativeHarness,
): Effect.Effect<SandboxMountPlanInput, SandboxError> =>
	Effect.tryPromise({
		try: async () => {
			const [artifactMounts, memoryMounts] = await Promise.all([
				artifacts.mounts(),
				memory.mounts(),
			])
			const skills: Array<G2SkillSource> = []
			const uploads: Array<MaterializedFile> = []
			const artifactEntries: Array<MaterializedMountEntry> = []

			for (const mountPath of artifactMounts) {
				if (mountPath.startsWith(`${SKILL_MOUNT_ROOT}/`)) {
					const name = mountPath.slice(SKILL_MOUNT_ROOT.length + 1)
					const files = await artifacts.files(mountPath, null)
					let skillContent = ""
					const extra: Array<MaterializedFile> = []
					for (const file of files) {
						const bytes = await readAllArtifactBytes(artifacts, mountPath, file.path, file.size)
						if (file.path === "SKILL.md") {
							skillContent = textDecoder.decode(bytes)
						} else {
							extra.push({ relativePath: file.path, content: bytes })
						}
					}
					if (skillContent !== "" || extra.length > 0) {
						skills.push({
							name,
							content: skillContent,
							...(extra.length > 0 ? { files: extra } : {}),
						})
					}
					continue
				}
				if (mountPath === FILE_MOUNT_ROOT) {
					const files = await artifacts.files(mountPath, null)
					for (const file of files) {
						const bytes = await readAllArtifactBytes(artifacts, mountPath, file.path, file.size)
						uploads.push({ relativePath: file.path, content: bytes })
					}
					continue
				}
				if (mountPath.startsWith(`${ARTIFACT_MOUNT_ROOT}/`)) {
					const name = mountPath.slice(ARTIFACT_MOUNT_ROOT.length + 1)
					const files = await artifacts.files(mountPath, null)
					const materialized: Array<MaterializedFile> = []
					for (const file of files) {
						const bytes = await readAllArtifactBytes(artifacts, mountPath, file.path, file.size)
						materialized.push({ relativePath: file.path, content: bytes })
					}
					artifactEntries.push({ name, files: materialized })
				}
			}

			const memoryStores: Array<MaterializedMemoryStore> = []
			for (const store of memoryMounts) {
				const listed = await memory.list(store.name)
				const materialized: Array<{ readonly relativePath: string; readonly content: string }> = []
				for (const file of listed) {
					const entry = await memory.read(store.name, file.path)
					if (entry !== null) {
						materialized.push({
							relativePath: toMountRelativePath(file.path),
							content: entry.content,
						})
					}
				}
				memoryStores.push({
					name: store.name,
					access: store.access,
					files: materialized,
				})
			}

			return {
				...(harness === undefined ? {} : { harness }),
				skills,
				uploads,
				artifacts: artifactEntries,
				memoryStores,
			} satisfies SandboxMountPlanInput
		},
		catch: (cause) =>
			new SandboxError({
				message: `Failed to load session mounts for sandbox materialization: ${String(cause)}`,
			}),
	})

export const makeSessionMemoryWriteBack = (memory: SessionMemory): MemoryWriteBackPort => ({
	write: (storeName, relativePath, content, expectedSha256) =>
		Effect.tryPromise({
			try: async () => {
				const memoryPath = toCanonicalMemoryPath(relativePath)
				if (expectedSha256 === null) {
					const outcome = await memory.write(storeName, memoryPath, content, true)
					if (!outcome.ok) {
						throw new Error(outcome.message)
					}
					return
				}
				if (memory.replace === undefined) {
					throw new Error(
						`Baseline CAS replacement is unavailable for memory '${storeName}/${relativePath}'.`,
					)
				}
				const outcome = await memory.replace(storeName, memoryPath, content, expectedSha256)
				if (!outcome.ok) {
					throw new Error(outcome.message)
				}
			},
			catch: (cause) =>
				new SandboxError({
					message: `Failed to write memory '${storeName}/${relativePath}': ${String(cause)}`,
				}),
		}),
	remove: (storeName, relativePath, expectedSha256) =>
		Effect.tryPromise({
			try: async () => {
				const memoryPath = toCanonicalMemoryPath(relativePath)
				const outcome = await memory.remove(storeName, memoryPath, expectedSha256)
				if (!outcome.ok && outcome.code !== "ENOENT") {
					throw new Error(outcome.message)
				}
			},
			catch: (cause) =>
				new SandboxError({
					message: `Failed to remove memory '${storeName}/${relativePath}': ${String(cause)}`,
				}),
		}),
})

const DEFAULT_NATIVE_RUNNER_ENTRY = "/srv/container/src/Serve.ts"
const NATIVE_STEP_ID_HEADER = "x-checkfu-native-step-id"
const NATIVE_STEP_REATTACH = "step-reattach"
const NATIVE_REATTACH_MISSING_EXIT = 44
const NATIVE_REATTACH_WAIT_MS = 60_000

const STEP_BRIDGE_SCRIPT = [
	'const fs = require("node:fs");',
	'const http = require("node:http");',
	'const { spawn } = require("node:child_process");',
	"const [reqPath, port, runnerEntry, extraHeadersJson] = process.argv.slice(1);",
	"const token = process.env.CHECKFU_NATIVE_CONTROL_TOKEN;",
	"(async () => {",
	"  if (!token) {",
	'    process.stderr.write("Missing CHECKFU_NATIVE_CONTROL_TOKEN for colocated native harness.");',
	"    process.exit(1);",
	"  }",
	"  const baseUrl = `http://127.0.0.1:${port}`;",
	"  const probe = async () => {",
	"    try {",
	"      const res = await fetch(`${baseUrl}/capabilities`, {",
	"        headers: { authorization: `Bearer ${token}` },",
	"        signal: AbortSignal.timeout(1000),",
	"      });",
	"      return res.status;",
	"    } catch {",
	"      return 0;",
	"    }",
	"  };",
	"  let status = await probe();",
	"  let runnerExitCode = null;",
	"  if (status === 0) {",
	"    if (!fs.existsSync(runnerEntry)) {",
	"      process.stderr.write(`Colocated native harness runtime (${runnerEntry}) is not installed in this sandbox image.`);",
	"      process.exit(127);",
	"    }",
	'    const child = spawn(process.execPath, ["--report-exclude-network", runnerEntry], {',
	'      cwd: process.env.HOME && fs.existsSync(process.env.HOME) ? process.env.HOME : "/",',
	'      stdio: "ignore",',
	"      detached: true,",
	"      env: process.env,",
	"    });",
	"    child.unref();",
	"    const deadline = Date.now() + 30000;",
	"    while (Date.now() < deadline) {",
	"      await new Promise((resolve) => setTimeout(resolve, 100));",
	"      status = await probe();",
	"      if (status !== 0 || child.exitCode !== null) break;",
	"    }",
	"    runnerExitCode = child.exitCode;",
	"  }",
	"  if (status !== 200) {",
	"    const startupDetail = runnerExitCode !== null ? `, runner exited with code ${runnerExitCode}` : (status === 0 ? ', timed out waiting for startup' : '');",
	"    process.stderr.write(`Colocated native harness server unavailable (capabilities status ${status}${startupDetail}).`);",
	"    process.exit(1);",
	"  }",
	'  const body = fs.readFileSync(reqPath, "utf8");',
	'  const bodyBytes = Buffer.from(body, "utf8");',
	'  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": bodyBytes.byteLength };',
	"  if (extraHeadersJson) Object.assign(headers, JSON.parse(extraHeadersJson));",
	"  const res = await new Promise((resolve, reject) => {",
	"    const req = http.request({",
	'      hostname: "127.0.0.1",',
	"      port: Number(port),",
	'      path: "/step",',
	'      method: "POST",',
	"      headers,",
	"      timeout: 0,",
	"      agent: false,",
	"    }, (incoming) => {",
	"      const chunks = [];",
	'      incoming.on("data", (chunk) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk));',
	'      incoming.on("end", () => resolve({ status: incoming.statusCode || 0, headers: incoming.headers, text: Buffer.concat(chunks).toString("utf8") }));',
	'      incoming.on("error", reject);',
	"    });",
	"    req.setTimeout(0);",
	'    req.on("error", reject);',
	"    req.end(bodyBytes);",
	"  });",
	"  if (res.status < 200 || res.status >= 300) {",
	'    const rawReason = res.headers["x-checkfu-native-failure"];',
	"    const reason = Array.isArray(rawReason) ? rawReason[0] : rawReason;",
	"    process.stderr.write(res.text || (reason ? `status ${res.status} (${reason})` : `status ${res.status}`));",
	"    process.exit(1);",
	"  }",
	"  process.stdout.write(res.text);",
	"})().catch((err) => { process.stderr.write(String(err)); process.exit(1); });",
].join("\n")

const ABORT_BRIDGE_SCRIPT = [
	"const [port, stepId] = process.argv.slice(1);",
	"const token = process.env.CHECKFU_NATIVE_CONTROL_TOKEN;",
	"(async () => {",
	"  if (!token) return;",
	"  const query = stepId ? `?stepId=${encodeURIComponent(stepId)}` : '';",
	"  await fetch(`http://127.0.0.1:${port}/abort${query}`, {",
	'    method: "POST",',
	"    headers: { authorization: `Bearer ${token}` },",
	"    signal: AbortSignal.timeout(5000),",
	"  }).catch(() => undefined);",
	"})();",
].join("\n")

const REATTACH_BRIDGE_SCRIPT = [
	"const [stepId, port, waitMs] = process.argv.slice(1);",
	"const token = process.env.CHECKFU_NATIVE_CONTROL_TOKEN;",
	"(async () => {",
	"  if (!token || !stepId) {",
	'    process.stderr.write("Missing token or stepId for colocated native harness reattach.");',
	"    process.exit(1);",
	"  }",
	"  const baseUrl = `http://127.0.0.1:${port}`;",
	"  const auth = { authorization: `Bearer ${token}` };",
	"  let capRes;",
	"  try {",
	"    capRes = await fetch(`${baseUrl}/capabilities`, { headers: auth, signal: AbortSignal.timeout(2000) });",
	"  } catch {",
	`    process.exit(${NATIVE_REATTACH_MISSING_EXIT});`,
	"  }",
	"  if (capRes.status !== 200) {",
	`    process.exit(${NATIVE_REATTACH_MISSING_EXIT});`,
	"  }",
	"  const caps = await capRes.json().catch(() => null);",
	`  if (!caps || !Array.isArray(caps.features) || !caps.features.includes(${JSON.stringify(NATIVE_STEP_REATTACH)})) {`,
	`    process.exit(${NATIVE_REATTACH_MISSING_EXIT});`,
	"  }",
	"  const stepPath = `${baseUrl}/step/${encodeURIComponent(stepId)}?wait_ms=${encodeURIComponent(waitMs)}`;",
	"  for (;;) {",
	"    const res = await fetch(stepPath, { headers: auth });",
	"    if (res.status === 202) {",
	"      await res.body?.cancel().catch(() => undefined);",
	"      continue;",
	"    }",
	"    if (res.status === 404) {",
	`      process.exit(${NATIVE_REATTACH_MISSING_EXIT});`,
	"    }",
	"    const text = await res.text();",
	"    if (res.status >= 200 && res.status < 300) {",
	"      process.stdout.write(text);",
	"      return;",
	"    }",
	'    const reason = res.headers.get("x-checkfu-native-failure");',
	"    process.stderr.write(text || (reason ? `status ${res.status} (${reason})` : `status ${res.status}`));",
	"    process.exit(1);",
	"  }",
	"})().catch((err) => { process.stderr.write(String(err)); process.exit(1); });",
].join("\n")

export const abortColocatedNativeStepInsideSandbox = (
	sandbox: Sandbox,
	controlToken: string,
	options?: {
		readonly stepId?: string
		readonly runnerPort?: number
	},
): Effect.Effect<void, SandboxError> =>
	sandbox
		.exec(
			[
				"node",
				"-e",
				ABORT_BRIDGE_SCRIPT,
				String(options?.runnerPort ?? NATIVE_HARNESS_PORT),
				...(options?.stepId === undefined ? [] : [options.stepId]),
			],
			{
				user: HARNESS_UNIX_USER,
				timeout: 5000,
				env: {
					HOME: HARNESS_HOME_DIR,
					CHECKFU_NATIVE_CONTROL_TOKEN: controlToken,
				},
			},
		)
		.pipe(Effect.asVoid)

const runStepInsideSandbox = (
	sandbox: Sandbox,
	step: NativeStepRequest,
	controlToken: string,
	options?: {
		readonly receiptToken?: string
		readonly stepId?: string
		readonly runnerPort?: number
		readonly runnerEntry?: string
		readonly requestDir?: string
		readonly stateDir?: string
		readonly env?: Readonly<Record<string, string>>
	},
): Effect.Effect<NativeStepResult, SandboxError> =>
	Effect.gen(function* () {
		const requestDir = options?.requestDir ?? HARNESS_SOCKET_DIR
		const stateDir = options?.stateDir ?? NATIVE_HARNESS_STATE_DIR
		const requestFile = `${requestDir}/step-${step.turn}-${step.results.length + 1}.json`
		const port = options?.runnerPort ?? NATIVE_HARNESS_PORT
		const runnerEntry = options?.runnerEntry ?? DEFAULT_NATIVE_RUNNER_ENTRY
		const forwardedEnv =
			step.nativeTools === true
				? {
						...DEFAULT_GIT_IDENTITY,
						...options?.env,
					}
				: undefined
		const payload = JSON.stringify({
			...step,
			...(forwardedEnv === undefined ? {} : { env: forwardedEnv }),
			protocol: NATIVE_STEP_PROTOCOL,
		})
		const extraHeaders: Record<string, string> = {}
		if (options?.receiptToken !== undefined) {
			extraHeaders[NATIVE_STEP_RECEIPT_HEADER] = options.receiptToken
		}
		if (options?.stepId !== undefined) {
			extraHeaders[NATIVE_STEP_ID_HEADER] = options.stepId
		}
		if (step.harness === "antigravity" && toolDeclarationsExceedBudget(step.tools)) {
			extraHeaders[NATIVE_ANTIGRAVITY_LAZY_HEADER] = "1"
		}
		yield* sandbox.exec([
			"mkdir",
			"-p",
			"--",
			requestDir,
			stateDir,
			G2_WORKSPACE_DIR,
			SESSION_OUTPUTS_PATH,
		])
		yield* sandbox.exec(["chmod", "0700", "--", requestDir, stateDir])
		yield* sandbox.exec([
			"chown",
			"-R",
			`${HARNESS_UNIX_USER}:${HARNESS_UNIX_USER}`,
			"--",
			stateDir,
		])
		yield* sandbox.exec([
			"chown",
			"-R",
			`${HARNESS_UNIX_USER}:${AGENT_UNIX_USER}`,
			"--",
			G2_WORKSPACE_DIR,
			SESSION_OUTPUTS_PATH,
		])
		yield* sandbox.exec([
			"chmod",
			"-R",
			"u+rwX,g+rwX",
			"--",
			G2_WORKSPACE_DIR,
			SESSION_OUTPUTS_PATH,
		])
		yield* sandbox.writeFile(requestFile, payload)
		yield* sandbox.exec(["chmod", "0600", "--", requestFile])
		yield* sandbox.exec([
			"chown",
			`${HARNESS_UNIX_USER}:${HARNESS_UNIX_USER}`,
			"--",
			requestDir,
			requestFile,
		])
		const outcome = yield* Effect.ensuring(
			sandbox
				.exec(
					[
						"node",
						"-e",
						STEP_BRIDGE_SCRIPT,
						requestFile,
						String(port),
						runnerEntry,
						JSON.stringify(extraHeaders),
					],
					{
						user: HARNESS_UNIX_USER,
						timeout: SANDBOX_TURN_TIMEOUT_MS,
						env: {
							HOME: HARNESS_HOME_DIR,
							CHECKFU_NATIVE_CONTROL_TOKEN: controlToken,
							CHECKFU_NATIVE_STATE_DIR: stateDir,
						},
					},
				)
				.pipe(
					Effect.onInterrupt(() =>
						Effect.ignore(
							abortColocatedNativeStepInsideSandbox(sandbox, controlToken, {
								runnerPort: port,
								...(options?.stepId === undefined ? {} : { stepId: options.stepId }),
							}),
						),
					),
				),
			Effect.ignore(sandbox.exec(["rm", "-f", "--", requestFile])),
		)
		if (outcome.exitCode !== 0) {
			const detail = outcome.stderr || `exit ${outcome.exitCode}`
			yield* Effect.logWarning("Colocated native harness step failed", {
				harness: step.harness,
				turn: step.turn,
				exitCode: outcome.exitCode,
				detail: detail.slice(0, 500),
			})
			return yield* new SandboxError({
				message: `Colocated native harness step failed: ${detail}`,
			})
		}
		return yield* Effect.try({
			try: () => {
				const { protocol: _protocol, ...result } = decodeWireResult(outcome.stdout)
				return result satisfies NativeStepResult
			},
			catch: (cause) =>
				new SandboxError({
					message: `Colocated native harness returned an invalid step result: ${String(cause)}`,
				}),
		})
	})

interface ColocatedNativeStepExecution {
	readonly result: NativeStepResult
	readonly mounts: SandboxMountSnapshot
	readonly memorySync: MemorySyncReport
}

/**
 * Runs a native harness step directly inside the session's workspace `SandboxMachine`:
 * 1. Materializes `/mnt/skills`, `/mnt/session/uploads`, `/mnt/artifacts`, and `/mnt/memory`.
 * 2. Executes the step inside the same container instance with Environment-enforced `allowWebSearch`.
 * 3. Syncs SHA-256-changed writable `/mnt/memory` edits back to Checkfu `SessionMemory`.
 */
export const executeColocatedNativeStep = (options: {
	readonly sandbox: Sandbox
	readonly step: NativeStepRequest
	readonly allowWebSearch: boolean
	readonly artifacts: SessionArtifacts
	readonly memory: SessionMemory
	readonly controlToken: string
	readonly receiptToken?: string
	readonly stepId?: string
	readonly runnerPort?: number
	readonly runnerEntry?: string
	readonly requestDir?: string
	readonly stateDir?: string
	readonly env?: Readonly<Record<string, string>>
	readonly onSnapshot?: (snapshot: SandboxMountSnapshot) => void
	readonly runInSandbox?: (
		sandbox: Sandbox,
		step: NativeStepRequest,
	) => Effect.Effect<NativeStepResult, SandboxError>
}): Effect.Effect<ColocatedNativeStepExecution, SandboxError> =>
	Effect.gen(function* () {
		const enforcedStep: NativeStepRequest = {
			...options.step,
			...(options.step.nativeTools === true ? { allowWebSearch: options.allowWebSearch } : {}),
		}
		const mountPlan = yield* loadSessionMountPlan(
			options.artifacts,
			options.memory,
			enforcedStep.harness,
		)
		const mounts = yield* materializeSandboxMounts(options.sandbox, {
			...mountPlan,
			cleanMissing: true,
		})
		options.onSnapshot?.(mounts)
		const runner =
			options.runInSandbox ??
			((sandbox: Sandbox, step: NativeStepRequest) =>
				runStepInsideSandbox(sandbox, step, options.controlToken, {
					...(options.receiptToken === undefined ? {} : { receiptToken: options.receiptToken }),
					...(options.stepId === undefined ? {} : { stepId: options.stepId }),
					...(options.runnerPort === undefined ? {} : { runnerPort: options.runnerPort }),
					...(options.runnerEntry === undefined ? {} : { runnerEntry: options.runnerEntry }),
					...(options.requestDir === undefined ? {} : { requestDir: options.requestDir }),
					...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
					...(options.env === undefined ? {} : { env: options.env }),
				}))
		const stepOutcome = yield* Effect.exit(runner(options.sandbox, enforcedStep))
		if (Exit.isFailure(stepOutcome)) {
			yield* syncMemoryMountsBack(
				options.sandbox,
				mounts,
				makeSessionMemoryWriteBack(options.memory),
			).pipe(
				Effect.tap((report) => Effect.sync(() => options.onSnapshot?.(report.nextSnapshot))),
				Effect.ignore,
			)
			return yield* Effect.failCause(stepOutcome.cause)
		}
		const memorySync = yield* syncMemoryMountsBack(
			options.sandbox,
			mounts,
			makeSessionMemoryWriteBack(options.memory),
		)
		options.onSnapshot?.(memorySync.nextSnapshot)
		return { result: stepOutcome.value, mounts, memorySync }
	})

export type ColocatedNativeStepReattach =
	| {
			readonly status: "completed"
			readonly result: NativeStepResult
			readonly memorySync?: MemorySyncReport
	  }
	| { readonly status: "missing" }

/**
 * Reattaches to an already-running or recently-completed colocated native step without
 * cold-booting a runner daemon or re-materializing mounts, then syncs writable `/mnt/memory`
 * changes back using the persisted mount snapshot from the original step launch.
 */
export const reattachColocatedNativeStep = (options: {
	readonly sandbox: Sandbox
	readonly stepId: string
	readonly memory: SessionMemory
	readonly controlToken: string
	readonly snapshot?: SandboxMountSnapshot
	readonly runnerPort?: number
	readonly waitMs?: number
	readonly onSnapshot?: (snapshot: SandboxMountSnapshot) => void
}): Effect.Effect<ColocatedNativeStepReattach, SandboxError> =>
	Effect.gen(function* () {
		const port = options.runnerPort ?? NATIVE_HARNESS_PORT
		const waitMs = options.waitMs ?? NATIVE_REATTACH_WAIT_MS
		const outcome = yield* options.sandbox.exec(
			["node", "-e", REATTACH_BRIDGE_SCRIPT, options.stepId, String(port), String(waitMs)],
			{
				user: HARNESS_UNIX_USER,
				timeout: SANDBOX_TURN_TIMEOUT_MS,
				env: {
					HOME: HARNESS_HOME_DIR,
					CHECKFU_NATIVE_CONTROL_TOKEN: options.controlToken,
				},
			},
		)
		if (outcome.exitCode === NATIVE_REATTACH_MISSING_EXIT) {
			return { status: "missing" as const }
		}
		if (outcome.exitCode !== 0) {
			const detail = outcome.stderr || `exit ${outcome.exitCode}`
			if (options.snapshot !== undefined) {
				yield* syncMemoryMountsBack(
					options.sandbox,
					options.snapshot,
					makeSessionMemoryWriteBack(options.memory),
				).pipe(
					Effect.tap((report) => Effect.sync(() => options.onSnapshot?.(report.nextSnapshot))),
					Effect.ignore,
				)
			}
			yield* Effect.logWarning("Colocated native harness reattach failed", {
				stepId: options.stepId,
				exitCode: outcome.exitCode,
				detail: detail.slice(0, 500),
			})
			return yield* new SandboxError({
				message: `Colocated native harness reattach failed: ${detail}`,
			})
		}
		const result = yield* Effect.try({
			try: () => {
				const { protocol: _protocol, ...decoded } = decodeWireResult(outcome.stdout)
				return decoded satisfies NativeStepResult
			},
			catch: (cause) =>
				new SandboxError({
					message: `Colocated native harness returned an invalid reattached result: ${String(cause)}`,
				}),
		})
		if (options.snapshot === undefined) {
			return { status: "completed" as const, result }
		}
		const memorySync = yield* syncMemoryMountsBack(
			options.sandbox,
			options.snapshot,
			makeSessionMemoryWriteBack(options.memory),
		)
		options.onSnapshot?.(memorySync.nextSnapshot)
		return { status: "completed" as const, result, memorySync }
	})
