import { execFile } from "node:child_process"
import { harnessContainerImage } from "@checkfu/harnesses/container-image"
import { createHash } from "node:crypto"
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { afterEach, expect, it } from "vitest"
import { sandboxImageTag } from "../src/SelfHosted/SandboxImage.ts"
import { colocatedImageTag, nativeImageTag } from "../scripts/Image.ts"
import { copySandboxImage } from "../scripts/Registry.ts"
import type { ImageCopyProgress } from "../src/Deployment/SandboxImageProgress.ts"

const bytes = (value: string) => new TextEncoder().encode(value)
const digest = (value: Uint8Array) => `sha256:${createHash("sha256").update(value).digest("hex")}`
const tag = `sha256-${"a".repeat(64)}`
const target = {
	origin: "https://registry.cloudflare.com",
	repository: `${"a".repeat(32)}/checkfu-sandbox`,
	authorization: "Basic private_cloudflare_credential",
}
const directories: Array<string> = []
const execute = promisify(execFile)

it("keeps browser and CLI source changes out of the native image build context", async () => {
	const root = await mkdtemp(join(tmpdir(), "checkfu-native-image-context-"))
	directories.push(root)
	const write = async (path: string, content: string) => {
		const file = join(root, path)
		await mkdir(dirname(file), { recursive: true })
		await writeFile(file, content)
	}
	await mkdir(join(root, "harness"), { recursive: true })
	await copyFile(
		join(harnessContainerImage().context, ".dockerignore"),
		join(root, "harness/.dockerignore"),
	)
	await write("package.json", '{"private":true}')
	await write("apps/app/package.json", '{"name":"dashboard"}')
	await write("apps/app/src/index.ts", "export const current = true")
	await write("apps/cli/src/index.ts", "export const current = true")
	await write("harness/container/Dockerfile", "FROM scratch\nCOPY . /srv\n")
	await write("harness/container/src/Serve.ts", "export const main = true")
	await write("harness/src/Protocol/Limits.ts", "export const MAX_MESSAGE_TEXT_LENGTH = 16_384")
	await write("packages/sdk/src/index.ts", "export const current = true")
	await write("tools/release/test.sh", "exit 0")
	const installed = await nativeImageTag(join(root, "harness"))
	await write("apps/app/src/index.ts", "export const current = false")
	await write("apps/cli/src/index.ts", "export const current = false")
	await write("packages/sdk/src/index.ts", "export const current = false")
	await write("tools/release/test.sh", "exit 1")
	await write("harness/container/test/Serve.test.ts", "export const test = true")
	await write("harness/container/.turbo/turbo-typecheck.log", "typecheck")
	await write("harness/src/Harness/Session.ts", "export const session = true")
	await write("harness/src/Protocol/CustomHarness.ts", "export const version = 1")
	expect(await nativeImageTag(join(root, "harness"))).toBe(installed)
	await write("harness/src/Protocol/Limits.ts", "export const MAX_MESSAGE_TEXT_LENGTH = 32_768")
	const newLimit = await nativeImageTag(join(root, "harness"))
	expect(newLimit).not.toBe(installed)
	await write("harness/container/src/Serve.ts", "export const main = false")
	expect(await nativeImageTag(join(root, "harness"))).not.toBe(newLimit)

	await write("colocated/Dockerfile", "ARG NATIVE_BASE_IMAGE\nFROM ${NATIVE_BASE_IMAGE}\n")
	const colocatedOriginal = await colocatedImageTag(join(root, "harness"), join(root, "colocated"))
	expect(colocatedOriginal).toMatch(/^sha256-[0-9a-f]{64}$/u)
	await write(
		"colocated/Dockerfile",
		"ARG NATIVE_BASE_IMAGE\nFROM ${NATIVE_BASE_IMAGE}\nRUN true\n",
	)
	expect(await colocatedImageTag(join(root, "harness"), join(root, "colocated"))).not.toBe(
		colocatedOriginal,
	)
})

afterEach(async () => {
	for (const root of directories.splice(0)) {
		await rm(root, { recursive: true, force: true })
	}
})

const registry = (
	options: {
		readonly corrupt?: "short" | "same-length"
		readonly chunked?: boolean
		readonly emptyLayer?: boolean
		readonly wrongManifest?: boolean
		readonly unsafe?: boolean
		readonly location?: string
		readonly unavailable?: boolean
		readonly lostLayerUpload?: "before-store" | "after-store" | "always"
	} = {},
) => {
	const blobs = [
		bytes('{"os":"linux","architecture":"amd64"}'),
		options.emptyLayer ? new Uint8Array() : bytes("sandbox tools layer"),
	]
	const manifest = bytes(
		JSON.stringify({
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			config: { digest: digest(blobs[0]!), size: blobs[0]!.length },
			layers: [{ digest: digest(blobs[1]!), size: blobs[1]!.length }],
		}),
	)
	const stored = new Map<string, Uint8Array>()
	let lostLayerResponse = false
	const calls: Array<{
		readonly url: string
		readonly method: string
		readonly auth: string | null
	}> = []
	const request: typeof fetch = async (input, init) => {
		const url = new URL(String(input))
		const method = init?.method ?? "GET"
		const auth = new Headers(init?.headers).get("Authorization")
		calls.push({ url: url.href, method, auth })
		if (url.host === "ghcr.io") {
			expect(auth ?? "").not.toContain("private_cloudflare_credential")
			if (url.pathname === "/token") {
				return Response.json(
					{ token: "public_pull_token" },
					{ status: options.unavailable ? 403 : 200 },
				)
			}
			if (url.pathname.endsWith(`/manifests/${tag}`)) {
				return Response.json(
					{
						manifests: [
							{ digest: digest(manifest), platform: { os: "linux", architecture: "amd64" } },
						],
					},
					{ headers: { "Content-Type": "application/vnd.oci.image.index.v1+json" } },
				)
			}
			if (url.pathname.endsWith(`/manifests/${digest(manifest)}`)) {
				return new Response(options.wrongManifest ? bytes("{}") : manifest, {
					headers: { "Content-Type": "application/vnd.oci.image.manifest.v1+json" },
				})
			}
			const found = blobs.find((blob) => url.pathname.endsWith(`/blobs/${digest(blob)}`))
			if (found) {
				if (options.corrupt === "short") {
					return new Response(found.slice(0, -1))
				}
				if (options.corrupt === "same-length") {
					return new Response(new Uint8Array(found.byteLength))
				}
				if (options.chunked && found.byteLength > 0) {
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(found.subarray(0, 5))
								controller.enqueue(found.subarray(5))
								controller.close()
							},
						}),
					)
				}
				return new Response(found.byteLength === 0 ? null : found)
			}
			throw new Error(`Unexpected source request ${url}`)
		}
		expect(url.origin).toBe(target.origin)
		expect(auth).toBe(target.authorization)
		expect(init?.redirect).toBe("manual")
		if (method === "HEAD") {
			return new Response(null, { status: stored.has(url.pathname.split("/").at(-1)!) ? 200 : 404 })
		}
		if (method === "POST") {
			return new Response(null, {
				status: 202,
				headers: {
					Location: options.unsafe
						? "https://attacker.invalid/upload"
						: (options.location ?? `/v2/${target.repository}/blobs/uploads/owned?state=keep`),
				},
			})
		}
		if (method === "PUT") {
			const body = new Uint8Array(await new Response(init?.body).arrayBuffer())
			const loseResponse =
				options.lostLayerUpload !== undefined &&
				url.searchParams.get("digest") === digest(blobs[1]!) &&
				(!lostLayerResponse || options.lostLayerUpload === "always")
			if (url.pathname.includes("/blobs/uploads/")) {
				expect(url.searchParams.getAll("state").at(-1)).toBe("keep")
				expect(digest(body)).toBe(url.searchParams.get("digest"))
			} else {
				expect(body).toEqual(manifest)
			}
			if (loseResponse && options.lostLayerUpload !== "after-store") {
				lostLayerResponse = true
				throw new TypeError("The socket connection was closed unexpectedly")
			}
			stored.set(digest(body), body)
			if (loseResponse) {
				lostLayerResponse = true
				throw new TypeError("The socket connection was closed unexpectedly")
			}
			return new Response(null, { status: 201 })
		}
		throw new Error(`Unexpected destination request ${method} ${url}`)
	}
	return { request, calls, stored, manifest, blobs }
}

it("copies a qualified image by digest and refuses a mismatched registry response before writing", async () => {
	const source = registry()
	const reference = digest(source.manifest)
	await expect(copySandboxImage(reference, target, source.request)).resolves.toBe(
		`registry.cloudflare.com/${target.repository}@${reference}`,
	)
	expect(source.calls.some(({ url }) => url.endsWith(`/manifests/${tag}`))).toBe(false)
	const bad = registry({ wrongManifest: true })
	await expect(copySandboxImage(reference, target, bad.request)).rejects.toThrow(
		"Sandbox image manifest failed its integrity check.",
	)
	expect(bad.calls.every(({ url }) => new URL(url).host === "ghcr.io")).toBe(true)
})

it.each([
	{ failure: "before-store", uploads: 2, starts: 3 },
	{ failure: "after-store", uploads: 1, starts: 2 },
] as const)(
	"recovers a closed layer upload connection ($failure)",
	async ({ failure, uploads, starts }) => {
		const r = registry({ lostLayerUpload: failure })
		await expect(copySandboxImage(tag, target, r.request)).resolves.toContain(digest(r.manifest))
		const layer = r.blobs[1]!
		const layerDigest = digest(layer)
		expect(r.stored.get(layerDigest)).toEqual(layer)
		expect(
			r.calls.filter(
				({ url, method }) =>
					method === "PUT" && new URL(url).searchParams.get("digest") === layerDigest,
			),
		).toHaveLength(uploads)
		expect(
			r.calls.filter(
				({ url, method }) => method === "GET" && url.endsWith(`/blobs/${layerDigest}`),
			),
		).toHaveLength(1)
		expect(
			r.calls.filter(
				({ url, method }) => method === "HEAD" && url.endsWith(`/blobs/${layerDigest}`),
			),
		).toHaveLength(2)
		expect(r.calls.filter(({ method }) => method === "POST")).toHaveLength(starts)
	},
)

it("ends a repeatedly interrupted layer upload after one retry without publishing the image", async () => {
	const r = registry({ lostLayerUpload: "always" })
	await expect(copySandboxImage(tag, target, r.request)).rejects.toThrow("socket connection")
	const layerDigest = digest(r.blobs[1]!)
	expect(
		r.calls.filter(
			({ url, method }) =>
				method === "PUT" && new URL(url).searchParams.get("digest") === layerDigest,
		),
	).toHaveLength(2)
	expect(r.stored.has(digest(r.manifest))).toBe(false)
})

it("does not retry a layer upload after the caller cancels deployment", async () => {
	const r = registry()
	const aborted = new AbortController()
	const reason = new Error("Deployment cancelled")
	const layerDigest = digest(r.blobs[1]!)
	const request: typeof fetch = (input, init) => {
		const url = new URL(String(input))
		if (init?.method === "PUT" && url.searchParams.get("digest") === layerDigest) {
			aborted.abort(reason)
			return Promise.reject(reason)
		}
		return r.request(input, init)
	}
	await expect(copySandboxImage(tag, target, request, aborted.signal)).rejects.toBe(reason)
	expect(r.calls.filter(({ method }) => method === "POST")).toHaveLength(2)
	expect(r.stored.has(digest(r.manifest))).toBe(false)
})

it("copies a verified Linux image over the registry protocol and reuses it without re-uploading", async () => {
	const r = registry({ chunked: true, emptyLayer: true })
	const progress: Array<ImageCopyProgress> = []
	const copy = () =>
		copySandboxImage(tag, target, r.request, undefined, (event) => progress.push(event))
	const image = await copy()
	expect(image).toBe(`registry.cloudflare.com/${target.repository}@${digest(r.manifest)}`)
	expect(r.stored.size).toBe(3)
	expect(progress).toEqual([
		{ action: "checking" },
		...r.blobs.flatMap((blob, index) =>
			["downloading", "uploading"].map((action) => ({
				action,
				index: index + 1,
				total: r.blobs.length,
				bytes: blob.length,
			})),
		),
	])
	progress.length = 0
	const writes = r.calls.filter(({ method }) => method === "PUT").length
	await expect(copy()).resolves.toBe(image)
	expect(progress).toEqual([{ action: "checking" }, { action: "available" }])
	expect(r.calls.filter(({ method }) => method === "PUT")).toHaveLength(writes)
})

it("stops before copying when the selected revision's public image has not been published", async () => {
	const r = registry()
	const request: typeof fetch = (input, init) =>
		String(input) === `https://ghcr.io/v2/checkfu/sandbox/manifests/${tag}`
			? Promise.resolve(new Response(null, { status: 404 }))
			: r.request(input, init)
	await expect(copySandboxImage(tag, target, request)).rejects.toThrow(
		"https://github.com/checkfu/checkfu/actions/workflows/sandbox-image.yml",
	)
	expect(r.calls.map(({ url }) => new URL(url).pathname)).toEqual(["/token"])
	expect(r.stored.size).toBe(0)
})

it.each([
	"owned?state=a%20b~%2f&flag&state=keep",
	`/v2/${target.repository}/blobs/uploads/owned?state=keep`,
	`${target.origin}/v2/${target.repository}/blobs/uploads/owned?state=keep`,
])("resolves a blob upload receipt against its POST URL (%s)", async (location) => {
	const r = registry({ location })
	await expect(copySandboxImage(tag, target, r.request)).resolves.toContain(digest(r.manifest))
	const uploads = r.calls.filter(
		({ method, url }) => method === "PUT" && url.includes("/blobs/uploads/"),
	)
	expect(uploads.map(({ url }) => new URL(url).pathname)).toEqual(
		r.blobs.map(() => `/v2/${target.repository}/blobs/uploads/owned`),
	)
	expect(uploads.map(({ url }) => new URL(url).search.split("&digest=")[0])).toEqual(
		r.blobs.map(() => new URL(location, "https://registry.example/").search),
	)
	expect(r.stored.size).toBe(3)
})

it("rejects corrupted blobs and unsafe upload locations before sending credentials or publishing a manifest", async () => {
	for (const [options, failure] of [
		[{ corrupt: "short" }, "integrity check"],
		[{ corrupt: "same-length" }, "integrity check"],
		[{ unsafe: true }, "unsafe upload location"],
		[{ location: "../other?state=keep" }, "unsafe upload location"],
		[{ location: "?state=keep" }, "unsafe upload location"],
		[{ location: "owned?%64igest=existing" }, "unsafe upload location"],
		[{ unavailable: true }, "unavailable"],
	] as const) {
		const r = registry(options)
		await expect(copySandboxImage(tag, target, r.request)).rejects.toThrow(failure)
		expect(r.calls.some(({ method }) => method === "PUT")).toBe(false)
		expect(r.stored.size).toBe(0)
	}
})

it.each([
	{ part: "layer", limit: 0, error: "layer failed its integrity check" },
	{ part: "index", limit: 4 * 1024 * 1024, error: "manifest exceeds the supported size" },
	{ part: "manifest", limit: 4 * 1024 * 1024, error: "manifest exceeds the supported size" },
	{ part: "token", limit: 64 * 1024, error: "token exceeds the supported size" },
] as const)(
	"cancels an oversized $part without consuming its tail",
	async ({ part, limit, error }) => {
		const r = registry()
		const [config] = r.blobs
		if (config === undefined) {
			throw new Error("Expected an image config")
		}
		const suffix = {
			layer: `/blobs/${digest(config)}`,
			index: `/manifests/${tag}`,
			manifest: `/manifests/${digest(r.manifest)}`,
			token: "/token",
		}[part]
		const expected = part === "layer" ? config.byteLength : limit
		let pulls = 0
		let cancelled = false
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls += 1
					controller.enqueue(new Uint8Array(pulls === 1 ? expected : 1))
					if (pulls === 3) {
						controller.close()
					}
				},
				cancel() {
					cancelled = true
				},
			},
			{ highWaterMark: 0 },
		)
		const request: typeof fetch = (input, init) => {
			const url = new URL(String(input))
			if (url.host === "ghcr.io" && url.pathname.endsWith(suffix)) {
				return Promise.resolve(new Response(body, { headers: { "content-length": "1" } }))
			}
			return r.request(input, init)
		}
		await expect(copySandboxImage(tag, target, request)).rejects.toThrow(error)
		expect(pulls).toBe(2)
		expect(cancelled).toBe(true)
		expect(body.locked).toBe(false)
		expect(r.calls.some(({ method }) => method === "POST" || method === "PUT")).toBe(false)
	},
)

it("propagates an interrupted blob transfer without starting an upload", async () => {
	const r = registry()
	const aborted = new AbortController()
	const reason = new Error("Transfer interrupted")
	const request: typeof fetch = (input, init) => {
		if (new URL(String(input)).pathname.includes("/blobs/sha256:") && init?.method !== "HEAD") {
			const signal = init?.signal
			return Promise.resolve(
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							signal?.addEventListener("abort", () => controller.error(signal.reason), {
								once: true,
							})
						},
						pull() {
							aborted.abort(reason)
						},
					}),
				),
			)
		}
		return r.request(input, init)
	}
	await expect(copySandboxImage(tag, target, request, aborted.signal)).rejects.toBe(reason)
	expect(r.calls.some(({ method }) => method === "POST" || method === "PUT")).toBe(false)
})

it("changes the image version when any build-context file changes, independently of the CLI version", async () => {
	const directory = await mkdtemp(join(tmpdir(), "checkfu-image-"))
	directories.push(directory)
	await writeFile(join(directory, "Dockerfile"), "FROM node:24-slim\n")
	const original = await sandboxImageTag(directory)
	await mkdir(join(directory, "tools"))
	await writeFile(join(directory, "tools", "hello.sh"), "echo hello\n")
	const extended = await sandboxImageTag(directory)
	expect(extended).not.toBe(original)
	await writeFile(join(directory, "tools", "hello.sh"), "echo changed\n")
	expect(await sandboxImageTag(directory)).not.toBe(extended)
})

it("runs the image tag entry point from a checkout containing a space and percent sign", async () => {
	const checkout = await mkdtemp(join(tmpdir(), "checkfu image %-"))
	directories.push(checkout)
	const script = join(checkout, "apps", "cli", "scripts", "Image.ts")
	const image = join(checkout, "apps", "api", "src", "Sandbox", "image")
	await mkdir(dirname(script), { recursive: true })
	await mkdir(image, { recursive: true })
	await copyFile(new URL("../scripts/Image.ts", import.meta.url), script)
	const sandboxImage = join(checkout, "apps", "cli", "src", "SelfHosted", "SandboxImage.ts")
	await mkdir(dirname(sandboxImage), { recursive: true })
	await copyFile(new URL("../src/SelfHosted/SandboxImage.ts", import.meta.url), sandboxImage)
	await writeFile(join(image, "Dockerfile"), "FROM scratch\n")
	const { stdout, stderr } = await execute("bun", [script], { cwd: checkout })
	expect(stderr).toBe("")
	expect(stdout).toBe(`${await sandboxImageTag(image)}\n`)
	expect(stdout.trim()).toMatch(/^sha256-[0-9a-f]{64}$/u)
})
