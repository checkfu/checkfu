import {
	ARTIFACT_MOUNT_ROOT,
	FILE_MOUNT_ROOT,
	SKILL_MOUNT_ROOT,
} from "@checkfu/domain/Session/SessionResource"
import {
	NATIVE_HARNESS_PORT,
	NATIVE_STEP_PROTOCOL,
	NATIVE_STEP_RECEIPT_HEADER,
	NativeStepWireResult,
} from "@checkfu/harnesses/native-protocol"
import type {
	NativeStepDispatch,
	NativeStepRequest,
	NativeStepResult,
} from "@checkfu/harnesses/native-protocol"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { SandboxError } from "../Sandbox/Sandboxes.ts"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"
import { HARNESS_SOCKET_DIR, HARNESS_UNIX_USER } from "./G2Bootstrap.ts"
import type { G2NativeHarness, G2SkillSource } from "./G2Bootstrap.ts"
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
	'const { spawn } = require("node:child_process");',
	"const [reqPath, port, runnerEntry, receiptHeader, receiptToken] = process.argv.slice(1);",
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
	"  if (status === 0) {",
	"    if (!fs.existsSync(runnerEntry)) {",
	"      process.stderr.write(`Colocated native harness runtime (${runnerEntry}) is not installed in this sandbox image.`);",
	"      process.exit(127);",
	"    }",
	'    const child = spawn(process.execPath, ["--report-exclude-network", runnerEntry], {',
	'      stdio: "ignore",',
	"      detached: true,",
	"      env: process.env,",
	"    });",
	"    child.unref();",
	"    const deadline = Date.now() + 30000;",
	"    while (Date.now() < deadline) {",
	"      await new Promise((resolve) => setTimeout(resolve, 100));",
	"      status = await probe();",
	"      if (status !== 0) break;",
	"    }",
	"  }",
	"  if (status !== 200) {",
	"    process.stderr.write(`Colocated native harness server unavailable (capabilities status ${status}).`);",
	"    process.exit(1);",
	"  }",
	'  const body = fs.readFileSync(reqPath, "utf8");',
	'  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };',
	"  if (receiptHeader && receiptToken) headers[receiptHeader] = receiptToken;",
	"  const res = await fetch(`${baseUrl}/step`, {",
	'    method: "POST",',
	"    headers,",
	"    body,",
	"  });",
	"  const text = await res.text();",
	"  if (!res.ok) {",
	"    process.stderr.write(text || `status ${res.status}`);",
	"    process.exit(1);",
	"  }",
	"  process.stdout.write(text);",
	"})().catch((err) => { process.stderr.write(String(err)); process.exit(1); });",
].join("\n")

const runStepInsideSandbox = (
	sandbox: Sandbox,
	step: NativeStepRequest,
	controlToken: string,
	options?: {
		readonly receiptToken?: string
		readonly runnerPort?: number
		readonly runnerEntry?: string
		readonly requestDir?: string
	},
): Effect.Effect<NativeStepResult, SandboxError> =>
	Effect.gen(function* () {
		const requestDir = options?.requestDir ?? HARNESS_SOCKET_DIR
		const requestFile = `${requestDir}/step-${step.turn}-${step.results.length + 1}.json`
		const port = options?.runnerPort ?? NATIVE_HARNESS_PORT
		const runnerEntry = options?.runnerEntry ?? DEFAULT_NATIVE_RUNNER_ENTRY
		const payload = JSON.stringify({ ...step, protocol: NATIVE_STEP_PROTOCOL })
		yield* sandbox.exec(["mkdir", "-p", "--", requestDir])
		yield* sandbox.exec(["chmod", "0700", "--", requestDir])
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
			sandbox.exec(
				[
					"node",
					"-e",
					STEP_BRIDGE_SCRIPT,
					requestFile,
					String(port),
					runnerEntry,
					...(options?.receiptToken === undefined
						? []
						: [NATIVE_STEP_RECEIPT_HEADER, options.receiptToken]),
				],
				{
					user: HARNESS_UNIX_USER,
					env: { CHECKFU_NATIVE_CONTROL_TOKEN: controlToken },
				},
			),
			Effect.ignore(sandbox.exec(["rm", "-f", "--", requestFile])),
		)
		if (outcome.exitCode !== 0) {
			return yield* new SandboxError({
				message: `Colocated native harness step failed: ${outcome.stderr || `exit ${outcome.exitCode}`}`,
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
	readonly runInSandbox?: (
		sandbox: Sandbox,
		step: NativeStepRequest,
	) => Effect.Effect<NativeStepResult, SandboxError>
}): Effect.Effect<ColocatedNativeStepExecution, SandboxError> =>
	Effect.gen(function* () {
		const enforcedStep: NativeStepRequest = {
			...options.step,
			nativeTools: true,
			allowWebSearch: options.allowWebSearch,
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

/**
 * Selects between the colocated `SessionWorkspace` (`SandboxMachine`) dispatcher and the legacy
 * `NativeHarnessMachine` dispatcher for a native step.
 */
export const dispatchNativeStep = (options: {
	readonly g2NativeHarnesses: boolean
	readonly step: NativeStepDispatch
	readonly runColocated: (step: NativeStepDispatch) => Promise<NativeStepResult>
	readonly runLegacy: (step: NativeStepDispatch) => Promise<NativeStepResult>
}): Promise<NativeStepResult> =>
	options.g2NativeHarnesses && options.step.nativeTools === true
		? options.runColocated(options.step)
		: options.runLegacy(options.step)
