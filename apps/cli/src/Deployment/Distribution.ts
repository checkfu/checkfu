import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { unpackTar } from "modern-tar"
import * as Schema from "effect/Schema"
import { readResponseBytes } from "./ResponseBytes.ts"
import { networkFailure } from "../Errors.ts"
import {
	ImageDigest,
	RELEASE_MANIFEST,
	RELEASE_TAG,
	REVISION,
	decodeRelease,
	releaseAsset,
	sha256Digest,
} from "./Release.ts"
import type { DeploymentRelease } from "./Release.ts"

export { REVISION } from "./Release.ts"
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const RUNTIME_MODE = 0o700
const decodeMain = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			ref: Schema.Literal("refs/heads/main"),
			object: Schema.Struct({ type: Schema.Literal("commit"), sha: Schema.String }),
		}),
	),
)
const decodeGithubRelease = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			tag_name: Schema.String.check(Schema.isPattern(RELEASE_TAG)),
			immutable: Schema.Literal(true),
			draft: Schema.Literal(false),
			prerelease: Schema.Literal(false),
			assets: Schema.Array(
				Schema.Struct({ name: Schema.String, digest: Schema.NullOr(ImageDigest) }),
			),
		}),
	),
)

export interface Distribution {
	readonly latest: (signal: AbortSignal) => Promise<string>
	readonly release?: (tag: string | undefined, signal: AbortSignal) => Promise<DeploymentRelease>
	readonly source: (revision: string, signal: AbortSignal) => Promise<Uint8Array>
	readonly download: (url: string, signal: AbortSignal) => Promise<Uint8Array>
}

const discardBody = (response: Response): void => {
	void response.body?.cancel().catch(() => undefined)
}

const checkResponseSignal = (response: Response, signal: AbortSignal): void => {
	if (signal.aborted) {
		discardBody(response)
		signal.throwIfAborted()
	}
}

const bytes = async (
	response: Response,
	limit: number,
	options: { readonly resource?: string; readonly onReadError?: () => Error } = {},
): Promise<Uint8Array> => {
	if (!response.ok) {
		discardBody(response)
		throw networkFailure(
			`${options.resource ?? "Download"} failed (HTTP ${response.status}). Retry when the service is available.`,
		)
	}
	if (response.body === null) {
		throw new Error("Download returned an empty response.")
	}
	return readResponseBytes(response.body, limit, undefined, options.onReadError)
}

const lookupFailure = (signal: AbortSignal, resource: string) => () => {
	signal.throwIfAborted()
	return networkFailure(
		`Could not fetch ${resource}. Check your connection and retry the original command with the same options.`,
	)
}

export const makeGithubDistribution = (
	request: typeof fetch = fetch,
	releaseToken?: string,
): Required<Distribution> => {
	const downloadAsset = async (url: string, signal: AbortSignal, limit: number) => {
		const failed = () => {
			signal.throwIfAborted()
			return networkFailure(
				"Could not fetch the deployment asset. Check your connection and retry the command.",
			)
		}
		const response = await request(url, {
			signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
		}).catch(() => {
			throw failed()
		})
		checkResponseSignal(response, signal)
		const contents = await bytes(response, limit, {
			resource: "Deployment asset download",
			onReadError: failed,
		})
		signal.throwIfAborted()
		return contents
	}
	const download: Distribution["download"] = (url, signal) =>
		downloadAsset(url, signal, 150 * 1024 * 1024)
	return {
		release: async (tag, signal) => {
			if (tag !== undefined && !RELEASE_TAG.test(tag)) {
				throw new Error("Use a release tag such as v1.2.3.")
			}
			const failed = lookupFailure(signal, "the Checkfu release")
			const response = await request(
				`https://api.github.com/repos/checkfu/checkfu/releases/${tag === undefined ? "latest" : `tags/${tag}`}`,
				{
					signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
					headers: {
						Accept: "application/vnd.github+json",
						"User-Agent": "checkfu-cli",
						...(releaseToken ? { Authorization: `Bearer ${releaseToken}` } : {}),
					},
					...(releaseToken ? { redirect: "error" } : {}),
				},
			).catch(() => {
				throw failed()
			})
			checkResponseSignal(response, signal)
			if (response.status === 404) {
				discardBody(response)
				throw new Error(
					"No qualified Checkfu release was found. Use --edge for a development stage.",
				)
			}
			const published = decodeGithubRelease(
				new TextDecoder().decode(await bytes(response, 512 * 1024, { onReadError: failed })),
			)
			const asset = published.assets.find(({ name }) => name === RELEASE_MANIFEST)
			if (
				asset === undefined ||
				asset.digest === null ||
				(tag !== undefined && published.tag_name !== tag)
			) {
				throw new Error("The published release has no qualified deployment manifest.")
			}
			const contents = await downloadAsset(
				releaseAsset(published.tag_name, RELEASE_MANIFEST),
				signal,
				64 * 1024,
			)
			if (sha256Digest(contents) !== asset.digest) {
				throw new Error("The deployment manifest failed its integrity check.")
			}
			const manifest = decodeRelease(new TextDecoder().decode(contents))
			if (manifest.tag !== published.tag_name) {
				throw new Error("The deployment manifest does not match its release tag.")
			}
			return manifest
		},
		latest: async (signal) => {
			// The public branch-ref response can outlive a push in a shared cache.
			const failed = lookupFailure(signal, "origin/main")
			const response = await request(
				`https://api.github.com/repos/checkfu/checkfu/git/ref/heads/main?request=${randomUUID()}`,
				{
					signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
					headers: { Accept: "application/vnd.github+json", "User-Agent": "checkfu-cli" },
				},
			).catch(() => {
				throw failed()
			})
			checkResponseSignal(response, signal)
			if (!response.ok) {
				discardBody(response)
				throw networkFailure(
					`Could not fetch origin/main (GitHub HTTP ${response.status}). Nothing was deployed; retry later.`,
				)
			}
			const { object } = decodeMain(
				new TextDecoder().decode(await bytes(response, 16 * 1024, { onReadError: failed })),
			)
			if (!REVISION.test(object.sha)) {
				throw new Error("GitHub returned an invalid main revision. Nothing was deployed.")
			}
			return object.sha
		},
		source: (revision, signal) =>
			download(`https://codeload.github.com/checkfu/checkfu/tar.gz/${revision}`, signal),
		download,
	}
}

/** No links, absolute paths, traversal, device entries, or executable archive modes. */
export const extract = async (archive: Uint8Array, directory: string): Promise<void> => {
	const expanded = await bytes(
		new Response(
			new Blob([Uint8Array.from(archive)]).stream().pipeThrough(new DecompressionStream("gzip")),
		),
		400 * 1024 * 1024,
	)
	const entries = await unpackTar(expanded)
	const seen = new Set<string>()
	let prefix: string | undefined
	for (const { header, data } of entries) {
		const parts = header.name.replace(/\/$/, "").split("/")
		prefix ??= parts[0]
		if (
			parts[0] !== prefix ||
			parts.some(
				(part) =>
					!part ||
					part === "." ||
					part === ".." ||
					part.includes("\\") ||
					part.includes(":") ||
					part.includes("\0"),
			)
		) {
			throw new Error("Unsafe deployment archive path.")
		}
		if (header.type !== "file" && header.type !== "directory") {
			throw new Error("Unsupported deployment archive entry.")
		}
		if (parts.length === 1 && header.type === "directory") {
			continue
		}
		if (parts.length < 2 || seen.has(header.name)) {
			throw new Error("Duplicate or invalid deployment archive entry.")
		}
		seen.add(header.name)
		const file = join(directory, ...parts.slice(1))
		if (header.type === "directory") {
			await mkdir(file, { recursive: true, mode: 0o700 })
		} else {
			await mkdir(dirname(file), { recursive: true, mode: 0o700 })
			await writeFile(file, data ?? new Uint8Array(), { flag: "wx", mode: 0o600 })
		}
	}
}

export interface RuntimeSpec {
	readonly version: string
	readonly targets: Readonly<Record<string, { readonly url: string; readonly integrity: string }>>
}

export const installRuntime = async (
	root: string,
	spec: RuntimeSpec,
	target: string,
	distribution: Distribution,
	signal: AbortSignal,
): Promise<string> => {
	const selected = spec.targets[target]
	if (selected === undefined) {
		throw new Error(
			`Managed deployment does not support ${target}. Use macOS or Linux on arm64 or x64.`,
		)
	}
	if (
		!/^\d+\.\d+\.\d+$/.test(spec.version) ||
		!selected.url.startsWith("https://registry.npmjs.org/@oven/") ||
		!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(selected.integrity)
	) {
		throw new Error("Invalid deployment runtime manifest.")
	}
	const runtimeRoot = join(root, `bun-${spec.version}-${target}`)
	const executable = join(runtimeRoot, "bin", "bun")
	if (await readyRuntime(runtimeRoot, executable, selected.integrity)) {
		return executable
	}
	await rm(runtimeRoot, { force: true, recursive: true })
	const temporary = `${runtimeRoot}.partial`
	await rm(temporary, { recursive: true, force: true })
	try {
		const archive = await distribution.download(selected.url, signal)
		if (`sha512-${createHash("sha512").update(archive).digest("base64")}` !== selected.integrity) {
			throw new Error("Deployment runtime failed its integrity check. Nothing was executed.")
		}
		await extract(archive, temporary)
		const binary = join(temporary, "bin", "bun")
		await chmod(binary, RUNTIME_MODE)
		await writeFile(join(temporary, "sha256"), digest(await readFile(binary)), { mode: 0o600 })
		await writeFile(join(temporary, "integrity"), selected.integrity, { mode: 0o600 })
		await rename(temporary, runtimeRoot)
		return executable
	} finally {
		await rm(temporary, { force: true, recursive: true })
	}
}

const readyRuntime = async (runtimeRoot: string, executable: string, integrity: string) => {
	try {
		if (
			!(await lstat(runtimeRoot)).isDirectory() ||
			!(await lstat(dirname(executable))).isDirectory() ||
			(await readFile(join(runtimeRoot, "integrity"), "utf8")) !== integrity
		) {
			return false
		}
		const expected = (await readFile(join(runtimeRoot, "sha256"), "utf8")).trim()
		if (!/^[a-f0-9]{64}$/.test(expected)) {
			return false
		}
		const file = await open(
			executable,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		)
		try {
			const stat = await file.stat()
			if (!stat.isFile() || stat.nlink !== 1 || digest(await file.readFile()) !== expected) {
				return false
			}
			if ((stat.mode & 0o7777) !== RUNTIME_MODE) {
				await file.chmod(RUNTIME_MODE)
			}
			return true
		} finally {
			await file.close()
		}
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			(error.code === "ENOENT" || error.code === "ELOOP")
		) {
			return false
		}
		throw error
	}
}
