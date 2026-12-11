import type {
	HarnessWorkspaceNativeFs,
	HarnessWorkspaceNativeFsEntry,
	HarnessWorkspaceNativeFsStat,
	HarnessWorkspaceNativeShellResult,
	HarnessWorkspaceNativeSkill,
	HarnessWorkspaceNativeWeb,
} from "@checkfu/harnesses"
import { SKILL_MOUNT_ROOT } from "@checkfu/domain/Session"
import type { Workspace } from "@cloudflare/computer"
import * as Predicate from "effect/Predicate"
import { readSkill } from "../Skills/ReadSkill.ts"
import { WORKING_DIRECTORY } from "./WorkspacePolicy.ts"
import type { WorkspaceToolResult } from "./WorkspaceTools.ts"

const MAX_WEB_FETCH_BYTES = 262_144
const DEFAULT_SHELL_TIMEOUT_MS = 120_000
const MAX_SHELL_TIMEOUT_MS = 600_000
const textDecoder = new TextDecoder()

export type NativeWorkspaceFsHandle = Pick<
	Workspace["fs"],
	"stat" | "lstat" | "writeFile" | "mkdir" | "rm" | "readdir"
> & {
	readonly readFile: (path: string) => Promise<ReadableStream<Uint8Array>>
}

const isEnoent = (error: unknown): boolean =>
	Predicate.hasProperty(error, "code") && error.code === "ENOENT"

const statOrNull = async (fs: NativeWorkspaceFsHandle, path: string) =>
	fs.stat(path).catch((error: unknown) => {
		if (isEnoent(error)) {
			return null
		}
		throw error
	})

const lstatOrNull = async (fs: NativeWorkspaceFsHandle, path: string) =>
	fs.lstat(path).catch((error: unknown) => {
		if (isEnoent(error)) {
			return null
		}
		throw error
	})

export type NativeWorkspaceOperation =
	| { readonly op: "stat"; readonly path: string }
	| { readonly op: "lstat"; readonly path: string }
	| { readonly op: "readBytes"; readonly path: string }
	| { readonly op: "writeBytes"; readonly path: string; readonly content: Uint8Array }
	| { readonly op: "deleteFile"; readonly path: string }
	| { readonly op: "listDir"; readonly path: string }
	| {
			readonly op: "shellExec"
			readonly command: string
			readonly cwd: string
			readonly timeoutMs: number
			readonly env?: Readonly<Record<string, string>>
			readonly stdin?: string
	  }
	| { readonly op: "listSkills" }
	| { readonly op: "getSkill"; readonly name: string }
	| { readonly op: "webFetch"; readonly url: string }

export type NativeWorkspaceOutcome =
	| { readonly op: "stat"; readonly stat: HarnessWorkspaceNativeFsStat | undefined }
	| { readonly op: "lstat"; readonly stat: HarnessWorkspaceNativeFsStat | undefined }
	| { readonly op: "readBytes"; readonly bytes: Uint8Array }
	| { readonly op: "writeBytes" }
	| { readonly op: "deleteFile" }
	| { readonly op: "listDir"; readonly entries: ReadonlyArray<HarnessWorkspaceNativeFsEntry> }
	| { readonly op: "shellExec"; readonly result: HarnessWorkspaceNativeShellResult }
	| { readonly op: "listSkills"; readonly skills: ReadonlyArray<HarnessWorkspaceNativeSkill> }
	| { readonly op: "getSkill"; readonly skill: HarnessWorkspaceNativeSkill | undefined }
	| {
			readonly op: "webFetch"
			readonly response: Awaited<ReturnType<NonNullable<HarnessWorkspaceNativeWeb["fetch"]>>>
	  }

export const resolveNativeFsPath = (raw: string): string => {
	const trimmed = raw.trim()
	if (trimmed === "" || trimmed === "." || trimmed === "/") {
		return WORKING_DIRECTORY
	}
	if (trimmed.startsWith("/")) {
		return trimmed
	}
	if (trimmed === "mnt" || trimmed.startsWith("mnt/")) {
		return `/${trimmed}`
	}
	if (trimmed === "workspace" || trimmed.startsWith("workspace/")) {
		return `/${trimmed}`
	}
	return `${WORKING_DIRECTORY}/${trimmed}`
}

const statTypeOf = (stat: {
	readonly isFile: boolean
	readonly isDirectory: boolean
	readonly isSymbolicLink: boolean
}): HarnessWorkspaceNativeFsStat["type"] =>
	stat.isSymbolicLink ? "symlink" : stat.isDirectory ? "directory" : stat.isFile ? "file" : "other"

const entryTypeOf = (entry: {
	readonly isFile: boolean
	readonly isDirectory: boolean
}): HarnessWorkspaceNativeFsEntry["type"] =>
	entry.isDirectory ? "directory" : entry.isFile ? "file" : "other"

const readStreamBytes = async (
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	maxBytes?: number,
): Promise<{ readonly bytes: Uint8Array; readonly truncated: boolean }> => {
	const reader = stream.getReader()
	const onAbort = () => {
		void reader.cancel(signal?.reason).catch(() => undefined)
	}
	signal?.addEventListener("abort", onAbort, { once: true })
	const chunks: Array<Uint8Array> = []
	let total = 0
	let truncated = false
	try {
		signal?.throwIfAborted()
		while (true) {
			const next = await reader.read()
			signal?.throwIfAborted()
			if (next.done) {
				break
			}
			const chunk = next.value
			if (maxBytes !== undefined && total + chunk.byteLength > maxBytes) {
				const remaining = maxBytes - total
				if (remaining > 0) {
					chunks.push(chunk.subarray(0, remaining))
					total += remaining
				}
				truncated = true
				await reader.cancel().catch(() => undefined)
				break
			}
			chunks.push(chunk)
			total += chunk.byteLength
		}
		const merged = new Uint8Array(total)
		let offset = 0
		for (const chunk of chunks) {
			merged.set(chunk, offset)
			offset += chunk.byteLength
		}
		return { bytes: merged, truncated }
	} finally {
		signal?.removeEventListener("abort", onAbort)
		reader.releaseLock()
	}
}

const parentDirOf = (path: string): string | null => {
	const index = path.lastIndexOf("/")
	return index <= 0 ? null : path.slice(0, index)
}

export const makeNativeWorkspaceFs = (fs: NativeWorkspaceFsHandle): HarnessWorkspaceNativeFs => ({
	root: WORKING_DIRECTORY,
	stat: async (path) => {
		const info = await statOrNull(fs, resolveNativeFsPath(path))
		if (info === null) {
			return undefined
		}
		return {
			type: statTypeOf(info),
			size: info.size,
			version: `${info.mtime}:${info.size}`,
		}
	},
	lstat: async (path) => {
		const info = await lstatOrNull(fs, resolveNativeFsPath(path))
		if (info === null) {
			return undefined
		}
		return {
			type: statTypeOf(info),
			size: info.size,
			version: `${info.mtime}:${info.size}`,
		}
	},
	readBytes: async (path, signal) => {
		const stream = await fs.readFile(resolveNativeFsPath(path))
		return (await readStreamBytes(stream, signal)).bytes
	},
	writeBytes: async (path, content) => {
		const target = resolveNativeFsPath(path)
		const parent = parentDirOf(target)
		if (parent !== null) {
			await fs.mkdir(parent, { recursive: true })
		}
		await fs.writeFile(target, content)
	},
	deleteFile: async (path) => {
		await fs.rm(resolveNativeFsPath(path), { force: true })
	},
	listDir: async (path) => {
		const entries = await fs.readdir(resolveNativeFsPath(path))
		return entries.map((entry) => ({
			name: entry.name,
			type: entryTypeOf(entry),
			size: entry.size,
			version: `${entry.mtime}:${entry.size}`,
		}))
	},
})

const readMountedSkill = async (
	fs: NativeWorkspaceFsHandle,
	directoryName: string,
	signal?: AbortSignal,
): Promise<HarnessWorkspaceNativeSkill | undefined> => {
	const skillPath = `${SKILL_MOUNT_ROOT}/${directoryName}/SKILL.md`
	const stat = await statOrNull(fs, skillPath)
	if (stat === null || !stat.isFile) {
		return undefined
	}
	const stream = await fs.readFile(skillPath)
	const { bytes } = await readStreamBytes(stream, signal)
	const markdown = textDecoder.decode(bytes)
	const parsed = await readSkill(markdown)
	if (!parsed.ok) {
		return undefined
	}
	return {
		name: parsed.name,
		description: parsed.description,
		path: skillPath,
		content: markdown,
	}
}

export const makeNativeWorkspaceSkills = (fs: NativeWorkspaceFsHandle) => ({
	list: async (signal?: AbortSignal): Promise<ReadonlyArray<HarnessWorkspaceNativeSkill>> => {
		const root = await statOrNull(fs, SKILL_MOUNT_ROOT)
		if (root === null || !root.isDirectory) {
			return []
		}
		const entries = await fs.readdir(SKILL_MOUNT_ROOT)
		const skills: Array<HarnessWorkspaceNativeSkill> = []
		for (const entry of entries) {
			if (!entry.isDirectory) {
				continue
			}
			const loaded = await readMountedSkill(fs, entry.name, signal)
			if (loaded !== undefined) {
				skills.push(loaded)
			}
		}
		return skills
	},
	get: async (
		name: string,
		signal?: AbortSignal,
	): Promise<HarnessWorkspaceNativeSkill | undefined> => {
		const trimmed = name.trim()
		if (trimmed === "" || trimmed.includes("/") || trimmed === "." || trimmed === "..") {
			return undefined
		}
		const direct = await readMountedSkill(fs, trimmed, signal)
		if (direct !== undefined) {
			return direct
		}
		const root = await statOrNull(fs, SKILL_MOUNT_ROOT)
		if (root === null || !root.isDirectory) {
			return undefined
		}
		const entries = await fs.readdir(SKILL_MOUNT_ROOT)
		for (const entry of entries) {
			if (!entry.isDirectory) {
				continue
			}
			const loaded = await readMountedSkill(fs, entry.name, signal)
			if (loaded !== undefined && loaded.name === trimmed) {
				return loaded
			}
		}
		return undefined
	},
})

export const makeNativeWorkspaceWeb = (
	egress: (request: Request) => Promise<Response>,
): NonNullable<HarnessWorkspaceNativeWeb["fetch"]> => {
	return async ({ url }, signal) => {
		let parsed: URL
		try {
			parsed = new URL(url)
		} catch {
			throw new Error(`Invalid URL for web fetch: ${url}`)
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error(`Unsupported URL protocol for web fetch: ${parsed.protocol}`)
		}
		const response = await egress(
			new Request(parsed.href, {
				method: "GET",
				redirect: "follow",
				...(signal === undefined ? {} : { signal }),
			}),
		)
		const contentType = response.headers.get("content-type") ?? undefined
		if (response.body === null) {
			return {
				url: response.url || parsed.href,
				statusCode: response.status,
				...(contentType === undefined ? {} : { contentType }),
				body: "",
			}
		}
		const { bytes, truncated } = await readStreamBytes(response.body, signal, MAX_WEB_FETCH_BYTES)
		return {
			url: response.url || parsed.href,
			statusCode: response.status,
			...(contentType === undefined ? {} : { contentType }),
			body: textDecoder.decode(bytes),
			...(truncated ? { truncated: true } : {}),
		}
	}
}

export const toNativeShellResult = (
	result: WorkspaceToolResult,
	aborted: boolean,
): HarnessWorkspaceNativeShellResult => {
	const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n")
	if (aborted) {
		return { exitCode: null, stdout: text, stderr: "", aborted: true }
	}
	const timedOut = /\[Stopped after \d+ seconds\.\]/u.test(text)
	const codeMatch = /\[Exit code (\d+)\.\]/u.exec(text)
	const exitCode = timedOut
		? null
		: codeMatch !== null
			? Number.parseInt(codeMatch[1] ?? "1", 10)
			: result.isError
				? 1
				: 0
	return {
		exitCode,
		stdout: text,
		stderr: "",
		...(timedOut ? { timedOut: true } : {}),
	}
}

export const runNativeWorkspaceOperation = async (
	op: NativeWorkspaceOperation,
	deps: {
		readonly onActive: <A>(work: (fs: NativeWorkspaceFsHandle) => Promise<A>) => Promise<A>
		readonly runCommand: (
			argv: ReadonlyArray<string>,
			settings: {
				readonly cwd: string
				readonly seconds: number
				readonly env?: Readonly<Record<string, string>>
				readonly stdin?: string
			},
			signal: AbortSignal,
		) => Promise<WorkspaceToolResult>
		readonly egress: (request: Request) => Promise<Response>
	},
	signal: AbortSignal,
): Promise<NativeWorkspaceOutcome> => {
	switch (op.op) {
		case "stat":
			return {
				op: "stat",
				stat: await deps.onActive((fs) => makeNativeWorkspaceFs(fs).stat(op.path, signal)),
			}
		case "lstat": {
			const stat = await deps.onActive(async (fs) => {
				const info = await lstatOrNull(fs, resolveNativeFsPath(op.path))
				if (info === null) {
					return undefined
				}
				return {
					type: statTypeOf(info),
					size: info.size,
					version: `${info.mtime}:${info.size}`,
				}
			})
			return { op: "lstat", stat }
		}
		case "readBytes":
			return {
				op: "readBytes",
				bytes: await deps.onActive((fs) => makeNativeWorkspaceFs(fs).readBytes(op.path, signal)),
			}
		case "writeBytes":
			await deps.onActive((fs) => makeNativeWorkspaceFs(fs).writeBytes(op.path, op.content, signal))
			return { op: "writeBytes" }
		case "deleteFile":
			await deps.onActive((fs) => makeNativeWorkspaceFs(fs).deleteFile(op.path, signal))
			return { op: "deleteFile" }
		case "listDir":
			return {
				op: "listDir",
				entries: await deps.onActive((fs) => makeNativeWorkspaceFs(fs).listDir(op.path, signal)),
			}
		case "shellExec": {
			const clampedMs = Math.max(
				1000,
				Math.min(op.timeoutMs || DEFAULT_SHELL_TIMEOUT_MS, MAX_SHELL_TIMEOUT_MS),
			)
			const seconds = Math.max(1, Math.ceil(clampedMs / 1000))
			const cwd = resolveNativeFsPath(op.cwd)
			const result = await deps.runCommand(
				["bash", "-c", op.command],
				{
					cwd,
					seconds,
					...(op.env === undefined ? {} : { env: op.env }),
					...(op.stdin === undefined ? {} : { stdin: op.stdin }),
				},
				signal,
			)
			return {
				op: "shellExec",
				result: toNativeShellResult(result, signal.aborted),
			}
		}
		case "listSkills":
			return {
				op: "listSkills",
				skills: await deps.onActive((fs) => makeNativeWorkspaceSkills(fs).list(signal)),
			}
		case "getSkill":
			return {
				op: "getSkill",
				skill: await deps.onActive((fs) => makeNativeWorkspaceSkills(fs).get(op.name, signal)),
			}
		case "webFetch":
			return {
				op: "webFetch",
				response: await makeNativeWorkspaceWeb(deps.egress)({ url: op.url }, signal),
			}
	}
}
