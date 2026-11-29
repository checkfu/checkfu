import type { Workspace } from "@cloudflare/computer"
import { MAX_INLINE_FILE_BYTES } from "@checkfu/sdk/Limits"
import { ArtifactPath, REPOSITORY_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import {
	ARTIFACT_MOUNT_ROOT,
	FILE_MOUNT_ROOT,
	SKILL_MOUNT_ROOT,
} from "@checkfu/domain/Session/SessionResource"
import * as Schema from "effect/Schema"
import type { CopyFileArguments } from "./WorkspaceTools.ts"

const isRelativePath = Schema.is(ArtifactPath)
const pathIn = (path: string, root: string): boolean =>
	path.startsWith(`${root}/`) && isRelativePath(path.slice(root.length + 1))

const isMountedFilePath = (path: string): boolean =>
	pathIn(path, FILE_MOUNT_ROOT) ||
	[ARTIFACT_MOUNT_ROOT, SKILL_MOUNT_ROOT].some((root) => {
		const endOfName = path.indexOf("/", root.length + 1)
		return (
			path.startsWith(`${root}/`) &&
			endOfName !== -1 &&
			isRelativePath(path.slice(root.length + 1, endOfName)) &&
			isRelativePath(path.slice(endOfName + 1))
		)
	})

const changed = () => new Error("The mounted file changed while it was being copied.")

const saveBytes = async (
	body: ReadableStream<Uint8Array>,
	size: number,
	signal: AbortSignal,
): Promise<Uint8Array> => {
	const reader = body.getReader()
	const stop = () => {
		void reader.cancel(signal.reason).catch(() => undefined)
	}
	signal.addEventListener("abort", stop, { once: true })
	const bytes = new Uint8Array(size)
	let offset = 0
	try {
		signal.throwIfAborted()
		while (true) {
			const chunk = await reader.read()
			signal.throwIfAborted()
			if (chunk.done) {
				if (offset !== size) {
					throw changed()
				}
				return bytes
			}
			if (offset + chunk.value.byteLength > size) {
				throw changed()
			}
			bytes.set(chunk.value, offset)
			offset += chunk.value.byteLength
		}
	} finally {
		signal.removeEventListener("abort", stop)
		stop()
		reader.releaseLock()
	}
}

type CopyFiles = Pick<Workspace["fs"], "lstat" | "mkdir" | "writeFile"> & {
	readonly readFile: (
		path: string,
		options: { readonly byteLength: number },
	) => Promise<ReadableStream<Uint8Array>>
}

export const copyMountedFile = async (
	fs: CopyFiles,
	{ source, path }: CopyFileArguments,
	signal: AbortSignal,
): Promise<void> => {
	if (!isMountedFilePath(source)) {
		throw new Error("Choose a file from a mounted File, Artifact, or Skill.")
	}
	if (!pathIn(path, REPOSITORY_MOUNT_ROOT)) {
		throw new Error("Choose a new file path under /workspace.")
	}
	signal.throwIfAborted()
	const stat = await fs.lstat(source)
	if (!stat.isFile) {
		throw new Error("Choose a single mounted file.")
	}
	if (stat.size > MAX_INLINE_FILE_BYTES) {
		throw new Error(`The source must be at most ${MAX_INLINE_FILE_BYTES} bytes.`)
	}
	signal.throwIfAborted()
	const body = await fs.readFile(source, { byteLength: stat.size + 1 })
	const bytes = await saveBytes(body, stat.size, signal)
	signal.throwIfAborted()
	await fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true })
	signal.throwIfAborted()
	await fs.writeFile(path, bytes, { exclusive: true })
}
