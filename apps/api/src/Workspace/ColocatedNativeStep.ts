import {
	ARTIFACT_MOUNT_ROOT,
	FILE_MOUNT_ROOT,
	SKILL_MOUNT_ROOT,
} from "@checkfu/domain/Session/SessionResource"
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

const loadSessionMountPlan = (
	harness: G2NativeHarness,
	artifacts: SessionArtifacts,
	memory: SessionMemory,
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
				harness,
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

const makeSessionMemoryWriteBack = (memory: SessionMemory): MemoryWriteBackPort => ({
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

const STEP_BRIDGE_SCRIPT = [
	'const fs = require("node:fs");',
	'const path = require("node:path");',
	'const { spawn } = require("node:child_process");',
	"const [reqPath, port, runnerEntry, extraHeadersJson] = process.argv.slice(1);",
	"const token = process.env.CHECKFU_NATIVE_CONTROL_TOKEN;",
	'const logPath = path.join(path.dirname(reqPath), "runner.log");',
	"const readLogTail = () => {",
	"  try {",
	'    const raw = fs.readFileSync(logPath, "utf8").trim();',
	'    if (raw === "") return "";',
	String.raw`    let scrubbed = raw.slice(-1000).replace(/\s+/g, " ").replace(/Bearer\s+\S+/gi, "Bearer [redacted]");`,
	'    if (token) scrubbed = scrubbed.split(token).join("[redacted]");',
	"    return scrubbed;",
	"  } catch {",
	'    return "";',
	"  }",
	"};",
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
	"  if (status === 0) {",
	"    if (!fs.existsSync(runnerEntry)) {",
	"      process.stderr.write(`Colocated native harness runtime (${runnerEntry}) is not installed in this sandbox image.`);",
	"      process.exit(127);",
	"    }",
	'    const logFd = fs.openSync(logPath, "a", 0o600);',
	'    const child = spawn(process.execPath, ["--report-exclude-network", runnerEntry], {',
	'      cwd: process.env.HOME && fs.existsSync(process.env.HOME) ? process.env.HOME : "/",',
	'      stdio: ["ignore", "ignore", logFd],',
	"      detached: true,",
	"      env: process.env,",
	"    });",
	"    fs.closeSync(logFd);",
	"    child.unref();",
	"    const deadline = Date.now() + 30000;",
	"    while (Date.now() < deadline) {",
	"      await new Promise((resolve) => setTimeout(resolve, 100));",
	"      status = await probe();",
	"      if (status !== 0 || child.exitCode !== null) break;",
	"    }",
	"  }",
	"  if (status !== 200) {",
	"    const tail = readLogTail();",
	'    process.stderr.write(`Colocated native harness server unavailable (capabilities status ${status}).${tail ? ` log=${tail}` : ""}`);',
	"    process.exit(1);",
	"  }",
	'  const body = fs.readFileSync(reqPath, "utf8");',
	'  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };',
	"  if (extraHeadersJson) Object.assign(headers, JSON.parse(extraHeadersJson));",
	"  const res = await fetch(`${baseUrl}/step`, {",
	'    method: "POST",',
	"    headers,",
	"    body,",
	"  });",
	"  const text = await res.text();",
	"  if (!res.ok) {",
	'    const reason = res.headers.get("x-checkfu-native-failure");',
	"    const summary = text || (reason ? `status ${res.status} (${reason})` : `status ${res.status}`);",
	"    const tail = readLogTail();",
	"    process.stderr.write(tail ? `${summary} | ${tail}` : summary);",
	"    process.exit(1);",
	"  }",
	"  process.stdout.write(text);",
	"})().catch((err) => { process.stderr.write(String(err)); process.exit(1); });",
].join("\n")

const ABORT_BRIDGE_SCRIPT = [
	"const [port] = process.argv.slice(1);",
	"const token = process.env.CHECKFU_NATIVE_CONTROL_TOKEN;",
	"(async () => {",
	"  if (!token) return;",
	"  await fetch(`http://127.0.0.1:${port}/abort`, {",
	'    method: "POST",',
	"    headers: { authorization: `Bearer ${token}` },",
	"    signal: AbortSignal.timeout(5000),",
	"  }).catch(() => undefined);",
	"})();",
].join("\n")

const DEFAULT_GIT_IDENTITY = {
	GIT_AUTHOR_NAME: "Checkfu",
	GIT_AUTHOR_EMAIL: "agent@checkfu.com",
	GIT_COMMITTER_NAME: "Checkfu",
	GIT_COMMITTER_EMAIL: "agent@checkfu.com",
} as const

const runStepInsideSandbox = (
	sandbox: Sandbox,
	step: NativeStepRequest,
	controlToken: string,
	options?: {
		readonly receiptToken?: string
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
							sandbox.exec(["node", "-e", ABORT_BRIDGE_SCRIPT, String(port)], {
								user: HARNESS_UNIX_USER,
								timeout: 5000,
								env: {
									HOME: HARNESS_HOME_DIR,
									CHECKFU_NATIVE_CONTROL_TOKEN: controlToken,
								},
							}),
						),
					),
				),
			Effect.ignore(sandbox.exec(["rm", "-f", "--", requestFile])),
		)
		if (outcome.exitCode !== 0) {
			const rawDetail = outcome.stderr || `exit ${outcome.exitCode}`
			const separator = rawDetail.indexOf(" | ")
			const summary = separator === -1 ? rawDetail : rawDetail.slice(0, separator)
			const runnerLog = separator === -1 ? undefined : rawDetail.slice(separator + 3)
			yield* Effect.logWarning("Colocated native harness step failed", {
				harness: step.harness,
				turn: step.turn,
				exitCode: outcome.exitCode,
				detail: summary.slice(0, 500),
				...(runnerLog === undefined ? {} : { runnerLog: runnerLog.slice(0, 500) }),
			})
			return yield* new SandboxError({
				message: `Colocated native harness step failed: ${summary}`,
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
	readonly runnerPort?: number
	readonly runnerEntry?: string
	readonly requestDir?: string
	readonly stateDir?: string
	readonly env?: Readonly<Record<string, string>>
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
			enforcedStep.harness,
			options.artifacts,
			options.memory,
		)
		const mounts = yield* materializeSandboxMounts(options.sandbox, mountPlan)
		const runner =
			options.runInSandbox ??
			((sandbox: Sandbox, step: NativeStepRequest) =>
				runStepInsideSandbox(sandbox, step, options.controlToken, {
					...(options.receiptToken === undefined ? {} : { receiptToken: options.receiptToken }),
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
			).pipe(Effect.ignore)
			return yield* Effect.failCause(stepOutcome.cause)
		}
		const memorySync = yield* syncMemoryMountsBack(
			options.sandbox,
			mounts,
			makeSessionMemoryWriteBack(options.memory),
		)
		return { result: stepOutcome.value, mounts, memorySync }
	})
