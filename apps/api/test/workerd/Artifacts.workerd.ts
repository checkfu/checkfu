import type {
	ArtifactResource,
	ArtifactVersionResource,
	ArtifactFileResource,
	ListArtifactVersionsResponse,
} from "@checkfu/sdk/Api"
import {
	MAX_ARTIFACT_FILES,
	MAX_INLINE_FILE_BYTES,
	MAX_INLINE_TOTAL_BYTES,
} from "@checkfu/sdk/Schemas"
import * as Base64 from "effect/encoding/Base64"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { beforeAll, afterAll, expect, it } from "vitest"
import { apiAt, AUTH_HEADERS, sleep, startAlchemyDev } from "./WorkerdStack.ts"

type ArtifactBody = typeof ArtifactResource.Encoded
type VersionBody = typeof ArtifactVersionResource.Encoded
type FileBody = typeof ArtifactFileResource.Encoded
type VersionPage = typeof ListArtifactVersionsResponse.Encoded
interface ErrorBody {
	readonly error: { readonly type: string; readonly message: string }
}

let worker: Awaited<ReturnType<typeof startAlchemyDev>>
beforeAll(async () => {
	const unusedProvider = "http://127.0.0.1:1"
	worker = await startAlchemyDev(unusedProvider, unusedProvider)
}, 420_000)
afterAll(async () => {
	await worker?.stop()
}, 30_000)

const { apiFetch } = apiAt(() => worker.baseUrl)
const call = (
	method: string,
	path: string,
	body?: unknown,
	headers?: Readonly<Record<string, string>>,
) => apiFetch(path, { method, body, ...(headers === undefined ? {} : { headers }) })
const json = <T>(response: Response) => response.json() as Promise<T>
const uploadFile = (filename: string, bytes: Uint8Array) =>
	fetch(`${worker.baseUrl}/v1/files?filename=${encodeURIComponent(filename)}`, {
		method: "POST",
		headers: { ...AUTH_HEADERS, "content-type": "application/octet-stream" },
		body: new Blob([new Uint8Array(bytes)]),
	})
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe])
const bytesOf = (length: number) =>
	Uint8Array.from({ length }, (_, index) => (index * 37 + 11) % 256)
const hexOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

const createStatus = (files: ReadonlyArray<unknown>) =>
	call("POST", "/v1/artifacts", { name: "A", files }).then((res) => res.status)
const typeFiles = (page: string) => [
	{ path: "index.html", content: page },
	{ path: "style.css", content: "body{}" },
]
const bytes = async (response: Response) => new Uint8Array(await response.arrayBuffer())

it(
	"infers a content type from the file name, wherever the file sits",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const created = await call("POST", "/v1/artifacts", {
			name: "Types",
			files: ["html", "dir/html", "index.html", "a/b.css"].map((path) => ({
				path,
				content: "x",
			})),
		})
		expect(created.status).toBe(201)
		const artifact = await json<ArtifactBody>(created)
		expect(artifact.files.map((file) => [file.path, file.content_type])).toEqual([
			["a/b.css", "text/css"],
			["dir/html", "application/octet-stream"],
			["html", "application/octet-stream"],
			["index.html", "text/html"],
		])
	},
)

it(
	"creates an artifact, adds a version, and reads files of each version back",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const created = await call("POST", "/v1/artifacts", {
			name: "Report",
			files: [
				{ path: "index.html", content: "<h1>v1</h1>" },
				{ path: "assets/logo.png", content: Base64.encode(PNG_BYTES), encoding: "base64" },
			],
		})
		expect(created.status).toBe(201)
		const artifact = await json<ArtifactBody>(created)
		expect(artifact).toMatchObject({
			type: "artifact",
			name: "Report",
			version: 1,
			file_count: 2,
			total_bytes: 11 + PNG_BYTES.byteLength,
		})
		expect(artifact.id).toMatch(/^art_[0-9a-f]{24}$/u)
		expect(artifact.files.map((file) => [file.path, file.content_type, file.size])).toEqual([
			["assets/logo.png", "image/png", PNG_BYTES.byteLength],
			["index.html", "text/html", 11],
		])

		const added = await call("POST", `/v1/artifacts/${artifact.id}/versions`, {
			version: 1,
			files: [{ path: "index.html", content: "<h1>v2</h1>", content_type: "text/plain" }],
		})
		expect(added.status).toBe(201)
		expect(await json<VersionBody>(added)).toMatchObject({
			type: "artifact_version",
			artifact_id: artifact.id,
			version: 2,
			file_count: 1,
			total_bytes: 11,
			files: [{ path: "index.html", content_type: "text/plain", size: 11 }],
		})

		const head = await json<ArtifactBody>(await call("GET", `/v1/artifacts/${artifact.id}`))
		expect(head).toMatchObject({ version: 2, file_count: 1, created_at: artifact.created_at })
		expect(head.files.map((file) => file.path)).toEqual(["index.html"])

		const first = await json<VersionBody>(
			await call("GET", `/v1/artifacts/${artifact.id}/versions/1`),
		)
		expect(first.files).toEqual(artifact.files)

		const text = await json<FileBody>(
			await call("GET", `/v1/artifacts/${artifact.id}/versions/1/file?file=index.html`),
		)
		expect(text).toMatchObject({
			type: "artifact_file",
			encoding: "utf8",
			content: "<h1>v1</h1>",
			content_type: "text/html",
		})
		const binary = await json<FileBody>(
			await call(
				"GET",
				`/v1/artifacts/${artifact.id}/versions/1/file?file=${encodeURIComponent("assets/logo.png")}`,
			),
		)
		expect(binary.encoding).toBe("base64")
		expect(binary.content).toBe(Base64.encode(PNG_BYTES))
		const second = await json<FileBody>(
			await call("GET", `/v1/artifacts/${artifact.id}/versions/2/file?file=index.html`),
		)
		expect(second.content).toBe("<h1>v2</h1>")
	},
)

it(
	"lists an artifact's versions newest first, a page at a time, without their files",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const artifact = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", {
				name: "Versions",
				files: [
					{ path: "index.html", content: "<h1>v1</h1>" },
					{ path: "notes.txt", content: "one" },
				],
			}),
		)
		const path = `/v1/artifacts/${artifact.id}/versions`
		expect(
			(
				await call("POST", path, {
					version: 1,
					files: [{ path: "index.html", content: "<h1>v2</h1>" }],
				})
			).status,
		).toBe(201)
		expect(
			(
				await call("POST", path, {
					version: 2,
					made_from: { artifact_id: artifact.id, version: 1 },
					files: [{ path: "extra.txt", content: "three" }],
				})
			).status,
		).toBe(201)

		const all = await json<VersionPage>(await call("GET", path))
		expect(all.next_page).toBeNull()
		expect(all.data.map((entry) => [entry.version, entry.file_count, entry.made_from])).toEqual([
			[3, 3, { artifact_id: artifact.id, version: 1 }],
			[2, 1, null],
			[1, 2, null],
		])
		expect(all.data[2]).toMatchObject({
			type: "artifact_version",
			artifact_id: artifact.id,
			total_bytes: 14,
			created_at: artifact.created_at,
		})
		expect(all.data.every((entry) => !("files" in entry))).toBe(true)

		const head = await json<VersionPage>(await call("GET", `${path}?limit=2`))
		expect(head.data.map((entry) => entry.version)).toEqual([3, 2])
		expect(head.next_page).toEqual(expect.any(String))
		const tail = await json<VersionPage>(
			await call("GET", `${path}?limit=2&page=${encodeURIComponent(head.next_page ?? "")}`),
		)
		expect(tail).toEqual({ data: [all.data[2]], next_page: null })

		const tampered = `${head.next_page ?? ""}0`
		expect((await call("GET", `${path}?page=${encodeURIComponent(tampered)}`)).status).toBe(400)

		expect((await call("DELETE", `/v1/artifacts/${artifact.id}`)).status).toBe(200)
		expect((await call("GET", path)).status).toBe(404)
	},
)

it(
	"answers 404 for a missing artifact, version, and file, and 409 for a stale version",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const files = [{ path: "a.txt", content: "a" }]
		expect((await call("GET", "/v1/artifacts/art_missing")).status).toBe(404)
		expect(
			(await call("POST", "/v1/artifacts/art_missing/versions", { version: 1, files })).status,
		).toBe(404)
		expect((await call("DELETE", "/v1/artifacts/art_missing")).status).toBe(404)

		const artifact = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", { name: "A", files }),
		)
		expect((await call("GET", `/v1/artifacts/${artifact.id}/versions/2`)).status).toBe(404)
		expect((await call("GET", `/v1/artifacts/${artifact.id}/versions/0`)).status).toBe(400)
		expect(
			(await call("GET", `/v1/artifacts/${artifact.id}/versions/1/file?file=b.txt`)).status,
		).toBe(404)
		const stale = await call("POST", `/v1/artifacts/${artifact.id}/versions`, {
			version: 2,
			files,
		})
		expect(stale.status).toBe(409)
		expect((await json<ErrorBody>(stale)).error.type).toBe("conflict_error")
		const invalid = [{ path: "a.bin", content: "***", encoding: "base64" }]
		expect(
			(
				await call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 2,
					files: invalid,
				})
			).status,
		).toBe(409)
		expect(
			(
				await call("POST", "/v1/artifacts/art_missing/versions", {
					version: 1,
					files: invalid,
				})
			).status,
		).toBe(404)
		expect(
			(
				await call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 1,
					files: invalid,
				})
			).status,
		).toBe(400)
		expect(
			(
				await call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 1,
					files: [{ path: "a.txt", content: "b" }],
				})
			).status,
		).toBe(201)
		expect(
			(
				await call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 1,
					files: invalid,
				})
			).status,
		).toBe(409)
	},
)

it(
	"rejects unsafe paths, duplicates, bad base64, and oversized uploads with 400",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		for (const path of [
			"",
			"/abs.txt",
			"../up.txt",
			"a/../b.txt",
			"a/./b.txt",
			"a//b.txt",
			"a/",
			String.raw`a\b.txt`,
			"a\nb.txt",
			".",
			"..",
			"x".repeat(513),
			String.fromCodePoint(0x1_f6_00).repeat(513),
			`a${String.fromCodePoint(0xd8_00)}`,
			`a${String.fromCodePoint(0x20_28)}b.txt`,
		]) {
			expect(await createStatus([{ path, content: "x" }]), JSON.stringify(path)).toBe(400)
		}
		const joiner = String.fromCodePoint(0x20_0d)
		for (const path of [
			"a.txt",
			".well-known/x",
			"a..b/c.d",
			"dir/sub/file name.txt",
			"..a",
			`family${joiner}emoji.png`,
			String.fromCodePoint(0x1_f6_00).repeat(512),
			`${String.fromCodePoint(0x6_45, 0x6_cc, 0x20_0c, 0x6_2e)}.txt`,
		]) {
			expect(await createStatus([{ path, content: "x" }]), JSON.stringify(path)).toBe(201)
		}
		expect(await createStatus([])).toBe(400)
		expect(
			await createStatus([
				{ path: "a.txt", content: "1" },
				{ path: "a.txt", content: "2" },
			]),
		).toBe(400)
		expect(await createStatus([{ path: "a.bin", content: "***", encoding: "base64" }])).toBe(400)
		for (const paths of [
			["docs", "docs/index.md"],
			["docs/index.md", "docs"],
			["a/b", "a/b/c/d.txt"],
		]) {
			expect(
				await createStatus(paths.map((path) => ({ path, content: "x" }))),
				paths.join(" + "),
			).toBe(400)
		}
		for (const paths of [
			["docs-old", "docs/x"],
			["a/b", "a/bc/d"],
			["a/b.txt", "a/b/c"],
		]) {
			expect(
				await createStatus(paths.map((path) => ({ path, content: "x" }))),
				paths.join(" + "),
			).toBe(201)
		}
		expect(
			await createStatus([{ path: "a.txt", content: "x", content_type: "text/html\r\nx: y" }]),
		).toBe(400)
		expect(
			await createStatus([
				{
					path: "a.txt",
					content: "x",
					content_type: `text/${String.fromCodePoint(0x1_7f)}tuff`,
				},
			]),
		).toBe(400)
		expect(
			await createStatus([
				{ path: "a.txt", content: "x", content_type: "Text/HTML; charset=UTF-8" },
			]),
		).toBe(201)
		for (const content_type of [
			'video/mp4; codecs="avc1.42E01E"',
			"text/plain; charset=utf-8; format=flowed",
		]) {
			expect(await createStatus([{ path: "a.bin", content: "x", content_type }])).toBe(201)
		}
		expect(
			await createStatus([{ path: "a.txt", content: `a${String.fromCodePoint(0xd8_00)}b` }]),
		).toBe(400)
		expect(
			await createStatus(
				Array.from({ length: MAX_ARTIFACT_FILES + 1 }, (_, index) => ({
					path: `f${index}.txt`,
					content: "x",
				})),
			),
		).toBe(400)
		expect(
			await createStatus([{ path: "big.txt", content: "x".repeat(MAX_INLINE_FILE_BYTES + 1) }]),
		).toBe(400)
		const chunk = "x".repeat(MAX_INLINE_FILE_BYTES)
		const count = Math.floor(MAX_INLINE_TOTAL_BYTES / MAX_INLINE_FILE_BYTES)
		expect(
			await createStatus(
				Array.from({ length: count }, (_, index) => ({ path: `f${index}`, content: chunk })),
			),
		).toBe(201)
		expect(
			await createStatus([
				...Array.from({ length: count }, (_, index) => ({ path: `f${index}`, content: chunk })),
				{ path: "one-more", content: "x" },
			]),
		).toBe(400)
	},
)

it(
	"replays an idempotent create and refuses the key for different files",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const body = { name: "A", files: [{ path: "a.txt", content: "a" }] }
		const headers = { "idempotency-key": "artifact-1" }
		const first = await json<ArtifactBody>(await call("POST", "/v1/artifacts", body, headers))
		const replay = await call("POST", "/v1/artifacts", body, headers)
		expect(replay.status).toBe(201)
		expect(await json<ArtifactBody>(replay)).toEqual(first)
		const changed = await call(
			"POST",
			"/v1/artifacts",
			{ name: "A", files: [{ path: "a.txt", content: "b" }] },
			headers,
		)
		expect(changed.status).toBe(409)
		expect(await json<unknown>(changed)).toMatchObject({
			type: "error",
			error: {
				type: "conflict_error",
				message: "Idempotency-Key was already used for a different request.",
				code: "idempotency_key_reused",
			},
		})
		const renamed = await call("POST", "/v1/artifacts", { ...body, name: "B" }, headers)
		expect(renamed.status).toBe(409)
		expect(await json<ArtifactBody>(await call("GET", `/v1/artifacts/${first.id}`))).toEqual(first)
		expect((await call("DELETE", `/v1/artifacts/${first.id}`)).status).toBe(200)
		const changedAfterDelete = await call("POST", "/v1/artifacts", { ...body, name: "B" }, headers)
		expect(changedAfterDelete.status).toBe(409)
		expect((await call("POST", "/v1/artifacts", body, headers)).status).toBe(404)
	},
)

it(
	"returns a file's exact text, including a leading byte order mark",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const content = `${String.fromCodePoint(0xfe_ff)}hi`
		const artifact = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", {
				name: "A",
				files: [{ path: "bom.txt", content }],
			}),
		)
		const file = await json<FileBody>(
			await call("GET", `/v1/artifacts/${artifact.id}/versions/1/file?file=bom.txt`),
		)
		expect(file).toMatchObject({ encoding: "utf8", size: 5, content })
	},
)

it(
	"accepts a full version of two-byte text sent as ASCII escapes",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const escaped = `${String.fromCodePoint(0x5c)}u0436`.repeat(MAX_INLINE_FILE_BYTES / 2)
		const count = MAX_INLINE_TOTAL_BYTES / MAX_INLINE_FILE_BYTES
		const files = Array.from(
			{ length: count },
			(_, index) => `{"path":"f${index}.txt","content":"${escaped}"}`,
		)
		const body = `{"name":"A","files":[${files.join(",")}]}`
		expect(body.length).toBeGreaterThan(MAX_INLINE_TOTAL_BYTES * 2.9)
		const created = await fetch(`${worker.baseUrl}/v1/artifacts`, {
			method: "POST",
			headers: { ...AUTH_HEADERS, "content-type": "application/json" },
			body,
		})
		expect(created.status).toBe(201)
		expect((await json<ArtifactBody>(created)).total_bytes).toBe(MAX_INLINE_TOTAL_BYTES)
	},
)

it(
	"answers a keyed replay with the artifact as its create made it",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const body = { name: "A", files: [{ path: "a.txt", content: "one" }] }
		const headers = { "idempotency-key": "create-as-made" }
		const created = await json<ArtifactBody>(await call("POST", "/v1/artifacts", body, headers))
		await call("POST", `/v1/artifacts/${created.id}/versions`, {
			version: 1,
			files: [{ path: "b.txt", content: "two" }],
		})
		expect(await json<ArtifactBody>(await call("POST", "/v1/artifacts", body, headers))).toEqual(
			created,
		)
	},
)

it(
	"searches literal Artifact names before paging and excludes deleted matches",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const create = (name: string) =>
			call("POST", "/v1/artifacts", {
				name,
				files: [{ path: "guide.txt", content: "Review one book." }],
			}).then(json<ArtifactBody>)
		const saved = await create("Café %_! Guide")
		await create("Café ABC Guide")
		const name = "  cafe\u0301 %_!  "
		const query = new URLSearchParams({ name, limit: "1" })
		const read = (params: URLSearchParams) =>
			call("GET", `/v1/artifacts?${params}`).then(
				json<{
					readonly data: ReadonlyArray<{ readonly id: string }>
					readonly next_page: string | null
				}>,
			)
		const first = await read(query)
		expect(first.data.map(({ id }) => id)).toEqual([saved.id])
		expect(first.next_page).toBeNull()
		const deleted = await create("Café %_! Deleted guide")
		expect((await call("DELETE", `/v1/artifacts/${deleted.id}`)).status).toBe(200)
		const immediately = await read(new URLSearchParams({ name }))
		expect(immediately.data.map(({ id }) => id)).toEqual([saved.id])
		for (let attempt = 0; attempt < 300; attempt++) {
			const { data, next_page } = await read(query)
			expect(data.some(({ id }) => id === deleted.id)).toBe(false)
			if (data[0]?.id === saved.id && next_page === null) {
				return
			}
			await sleep(10)
		}
		throw new Error("Timed out waiting for the deleted Artifact to leave the search index.")
	},
)

it(
	"commits one version when the same upload arrives twice at once",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const { id } = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", {
				name: "A",
				files: [{ path: "a.txt", content: "a" }],
			}),
		)
		const body = { version: 1, files: [{ path: "b.txt", content: "kept" }] }
		const [first, second] = await Promise.all([
			call("POST", `/v1/artifacts/${id}/versions`, body),
			call("POST", `/v1/artifacts/${id}/versions`, body),
		])
		expect(first.status).toBe(201)
		expect(second.status).toBe(201)
		expect((await json<VersionBody>(first)).version).toBe(2)
		expect((await json<VersionBody>(second)).version).toBe(2)
		const head = await call("GET", `/v1/artifacts/${id}`)
		expect((await json<ArtifactBody>(head)).version).toBe(2)
	},
)

it(
	"answers a retry with the committed artifact or version after the source file is deleted",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const file = await json<{ id: string }>(await uploadFile("data.bin", bytesOf(64)))
		const body = { name: "Kept", files: [{ path: "data.bin", file_id: file.id }] }
		const created = await call("POST", "/v1/artifacts", body, {
			"idempotency-key": "from-file",
		})
		expect(created.status).toBe(201)
		const artifact = await json<ArtifactBody>(created)
		const next = {
			version: 1,
			files: [
				{ path: "copy.bin", file_id: file.id },
				{ path: "note.txt", content: "hi" },
			],
		}
		const versions = `/v1/artifacts/${artifact.id}/versions`
		expect((await call("POST", versions, next)).status).toBe(201)

		expect((await call("DELETE", `/v1/files/${file.id}`)).status).toBe(200)
		const retried = await call("POST", "/v1/artifacts", body, {
			"idempotency-key": "from-file",
		})
		expect(retried.status).toBe(201)
		expect((await json<ArtifactBody>(retried)).id).toBe(artifact.id)
		const resent = await call("POST", versions, next)
		expect(resent.status).toBe(201)
		expect((await json<VersionBody>(resent)).version).toBe(2)

		const fresh = await call("POST", "/v1/artifacts", body, {
			"idempotency-key": "another-key",
		})
		expect(fresh.status).toBe(404)
		expect((await call("POST", versions, { ...next, version: 2 })).status).toBe(404)
	},
)

it(
	"keeps existing-version digests separate from imported file IDs",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const data = bytesOf(32)
		const digest = hexOf(data)
		const first = await json<{ id: string }>(await uploadFile("first.bin", data))
		const second = await json<{ id: string }>(await uploadFile("second.bin", data))
		const created = await call("POST", "/v1/artifacts", {
			name: "Version membership",
			files: [{ path: "original.txt", content: "original version" }],
		})
		expect(created.status).toBe(201)
		const { id } = await json<ArtifactBody>(created)
		const versions = `/v1/artifacts/${id}/versions`
		const mismatched = await call("POST", versions, {
			version: 1,
			files: [
				{ path: "new.bin", file_id: first.id },
				{ path: "alias.bin", sha256: digest },
			],
		})
		expect(mismatched.status).toBe(400)
		expect((await json<ErrorBody>(mismatched)).error.message).toContain(
			"not a file of the current version",
		)

		expect((await call("DELETE", `/v1/files/${first.id}`)).status).toBe(200)
		const entries = [
			{ path: "gone.bin", file_id: first.id },
			{ path: "ready.bin", file_id: second.id },
		]
		for (const files of [entries, entries.toReversed()]) {
			const refused = await call("POST", versions, { version: 1, files })
			expect(refused.status).toBe(404)
			expect((await json<ErrorBody>(refused)).error.message).toBe(`File ${first.id} not found.`)
		}
		const accepted = await call("POST", versions, {
			version: 1,
			files: [{ path: "ready.bin", file_id: second.id }],
		})
		expect(accepted.status).toBe(201)
		expect((await json<VersionBody>(accepted)).version).toBe(2)
	},
)

it(
	"refuses an entry that names its bytes two ways",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const file = await json<{ id: string }>(await uploadFile("data.bin", bytesOf(8)))
		for (const entry of [
			{ path: "a.bin", file_id: file.id, content: "x" },
			{ path: "a.bin", file_id: file.id, sha256: "0".repeat(64) },
		]) {
			expect((await call("POST", "/v1/artifacts", { name: "Both", files: [entry] })).status).toBe(
				400,
			)
		}
	},
)

it(
	"refuses a new version that would silently drop the files its made_from supplied",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const base = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", {
				name: "Base t",
				files: [{ path: "base.css", content: "x{}" }],
			}),
		)
		const from = { artifact_id: base.id, version: 1 }
		const child = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", {
				name: "Child t",
				made_from: from,
				files: [{ path: "c.md", content: "c" }],
			}),
		)
		const versions = `/v1/artifacts/${child.id}/versions`
		const dropped = await call("POST", versions, {
			version: 1,
			files: [{ path: "c.md", content: "c2" }],
		})
		expect(dropped.status).toBe(400)
		expect((await json<{ error: { message: string } }>(dropped)).error.message).toBe(
			`Version 1 was made from artifact ${base.id} version 1, and this version leaves out its base.css. Send made_from again to keep its files, or send them in files.`,
		)
		const kept = await call("POST", versions, {
			version: 1,
			made_from: from,
			files: [{ path: "c.md", content: "c2" }],
		})
		expect(kept.status).toBe(201)
		const flattened = await call("POST", versions, {
			version: 2,
			files: [
				{ path: "base.css", content: "x{}" },
				{ path: "c.md", content: "c3" },
			],
		})
		expect(flattened.status).toBe(201)
		const latest = await json<ArtifactBody & { readonly made_from: unknown }>(
			await call("GET", `/v1/artifacts/${child.id}`),
		)
		expect(latest.made_from).toBeNull()
		expect(latest.files.map((file) => file.path)).toEqual(["base.css", "c.md"])
		expect(
			(await call("POST", versions, { version: 3, files: [{ path: "c.md", content: "c4" }] }))
				.status,
		).toBe(201)
	},
)

it(
	"makes an artifact from another artifact's version: its files, plus the new artifact's own",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const type = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", { name: "Document type", files: typeFiles("v1") }),
		)
		const from = (version: number) => ({ artifact_id: type.id, version })

		const read = (id: string, version: number, file: string) =>
			call("GET", `/v1/artifacts/${id}/versions/${version}/content?file=${file}`).then((res) =>
				res.text(),
			)

		const created = await call("POST", "/v1/artifacts", {
			name: "Q3 notes",
			made_from: from(1),
			files: [{ path: "content.md", content: "# Q3" }],
		})
		expect(created.status).toBe(201)
		const made = await json<ArtifactBody>(created)
		expect(made.files.map((file) => file.path)).toEqual(["content.md", "index.html", "style.css"])
		expect(made.made_from).toEqual(from(1))
		expect(await read(made.id, 1, "index.html")).toBe("v1")
		expect(await read(made.id, 1, "content.md")).toBe("# Q3")
		expect(
			(await json<ArtifactBody>(await call("GET", `/v1/artifacts/${type.id}`))).made_from,
		).toBeNull()

		const bare = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", { name: "Bare", made_from: from(1) }),
		)
		expect(bare.files.map((file) => file.path)).toEqual(["index.html", "style.css"])

		const key = { "idempotency-key": "from-type" }
		const keyed = { name: "Keyed", made_from: from(1), files: [{ path: "a.md", content: "a" }] }
		const first = await json<ArtifactBody>(await call("POST", "/v1/artifacts", keyed, key))
		expect((await json<ArtifactBody>(await call("POST", "/v1/artifacts", keyed, key))).id).toBe(
			first.id,
		)

		expect(
			(await call("POST", "/v1/artifacts", { name: keyed.name, made_from: from(1) }, key)).status,
		).toBe(409)
		expect(
			(
				await call(
					"POST",
					"/v1/artifacts",
					{ ...keyed, files: [...keyed.files, typeFiles("v1")[0]] },
					key,
				)
			).status,
		).toBe(409)
		const matchingType = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", { name: "Identical type", files: typeFiles("v1") }),
		)
		const other = { artifact_id: matchingType.id, version: 1 }
		expect((await call("POST", "/v1/artifacts", { ...keyed, made_from: other }, key)).status).toBe(
			409,
		)
		const versions = `/v1/artifacts/${first.id}/versions`
		const second = { version: 1, made_from: other, files: keyed.files }
		expect((await call("POST", versions, second)).status).toBe(201)
		expect((await call("POST", versions, { ...second, made_from: from(1) })).status).toBe(409)
		expect(await json<ArtifactBody>(await call("POST", "/v1/artifacts", keyed, key))).toEqual(first)
		expect((await call("DELETE", `/v1/artifacts/${matchingType.id}`)).status).toBe(200)
		expect((await call("POST", versions, { version: 1, made_from: other })).status).toBe(409)
		const retriedVersion = await call("POST", versions, second)
		expect(retriedVersion.status).toBe(201)
		expect((await json<ArtifactBody>(retriedVersion)).made_from).toEqual(other)

		const clash = await call("POST", "/v1/artifacts", {
			name: "Clash",
			made_from: from(1),
			files: [{ path: "index.html", content: "mine" }],
		})
		expect(clash.status).toBe(400)
		expect((await json<ErrorBody>(clash)).error.message).toContain(
			`index.html comes from artifact ${type.id} and cannot be replaced`,
		)
		const status = (body: unknown) => call("POST", "/v1/artifacts", body).then((res) => res.status)
		expect(await status({ name: "X", made_from: from(2) })).toBe(404)
		expect(
			await status({
				name: "X",
				made_from: { artifact_id: "art_000000000000000000000000", version: 1 },
			}),
		).toBe(404)
		expect(await status({ name: "X", made_from: { artifact_id: type.id } })).toBe(400)
		expect(await status({ name: "X", made_from: { ...from(1), extra: true } })).toBe(400)

		expect(
			(
				await call("POST", `/v1/artifacts/${type.id}/versions`, {
					version: 1,
					files: typeFiles("v2"),
				})
			).status,
		).toBe(201)
		expect(await read(made.id, 1, "index.html")).toBe("v1")

		const content = made.files.find((file) => file.path === "content.md")?.sha256 ?? ""
		const adopted = await call("POST", `/v1/artifacts/${made.id}/versions`, {
			version: 1,
			made_from: from(2),
			files: [{ path: "content.md", sha256: content }],
		})
		expect(adopted.status).toBe(201)
		expect((await json<{ made_from: unknown }>(adopted)).made_from).toEqual(from(2))
		expect(await read(made.id, 2, "index.html")).toBe("v2")
		expect(await read(made.id, 2, "content.md")).toBe("# Q3")
		const version = async (number: number) =>
			(await json<VersionBody>(await call("GET", `/v1/artifacts/${made.id}/versions/${number}`)))
				.made_from
		expect(await version(1)).toEqual(from(1))
		expect(await version(2)).toEqual(from(2))

		const plainKey = { "idempotency-key": "plain-before-type" }
		const plainBody = {
			name: "Initially plain",
			files: [{ path: "plain.md", content: "plain" }],
		}
		const plainCreated = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", plainBody, plainKey),
		)
		expect(
			(
				await call("POST", `/v1/artifacts/${plainCreated.id}/versions`, {
					version: 1,
					made_from: from(2),
				})
			).status,
		).toBe(201)
		expect(
			await json<ArtifactBody>(await call("POST", "/v1/artifacts", plainBody, plainKey)),
		).toEqual(plainCreated)

		expect((await call("DELETE", `/v1/artifacts/${type.id}`)).status).toBe(200)
		expect(await read(made.id, 2, "index.html")).toBe("v2")
		expect(await read(made.id, 1, "style.css")).toBe("body{}")
		const retried = await call("POST", "/v1/artifacts", keyed, key)
		expect(retried.status).toBe(201)
		expect(await json<ArtifactBody>(retried)).toEqual(first)
		expect(await status({ name: "Late", made_from: from(2) })).toBe(404)

		const plain = await call("POST", `/v1/artifacts/${made.id}/versions`, {
			version: 2,
			files: [{ path: "index.html", content: "on its own" }],
		})
		expect((await json<{ made_from: unknown }>(plain)).made_from).toBeNull()
		expect(await version(2)).toEqual(from(2))
		expect(
			(await json<ArtifactBody>(await call("GET", `/v1/artifacts/${made.id}`))).made_from,
		).toBeNull()

		const again = await call("POST", `/v1/artifacts/${made.id}/versions`, {
			version: 3,
			made_from: { artifact_id: made.id, version: 1 },
			files: [{ path: "extra.txt", content: "more" }],
		})
		expect(again.status).toBe(201)
		expect(await read(made.id, 4, "index.html")).toBe("v1")
		expect(await read(made.id, 4, "extra.txt")).toBe("more")
	},
)

it("refuses an artifact with no files", { timeout: 60_000, tags: ["acceptance"] }, async () => {
	expect((await call("POST", "/v1/artifacts", { name: "Empty" })).status).toBe(400)
	expect((await call("POST", "/v1/artifacts", { name: "Empty", files: [] })).status).toBe(400)
})

it(
	"takes a zero-byte file, and sends a file too large for JSON to the raw download",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const large = bytesOf(MAX_INLINE_FILE_BYTES + 1)
		const emptyFile = await json<{ id: string }>(await uploadFile("empty.txt", new Uint8Array(0)))
		const largeFile = await json<{ id: string }>(await uploadFile("large.bin", large))
		const artifact = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", {
				name: "A",
				files: [
					{ path: "empty.txt", file_id: emptyFile.id },
					{ path: "large.bin", file_id: largeFile.id },
				],
			}),
		)
		expect(artifact).toMatchObject({ version: 1, total_bytes: large.byteLength })
		const asJson = (path: string) =>
			call("GET", `/v1/artifacts/${artifact.id}/versions/1/file?file=${path}`)
		expect(await json(await asJson("empty.txt"))).toMatchObject({ size: 0, content: "" })
		const refused = await asJson("large.bin")
		expect(refused.status).toBe(400)
		const message = (await json<ErrorBody>(refused)).error.message
		expect(message).toContain("checkfu artifacts download")
		expect(message).toContain("/content?file=large.bin")
		const raw = await call("GET", `/v1/artifacts/${artifact.id}/versions/1/content?file=large.bin`)
		expect((await raw.arrayBuffer()).byteLength).toBe(large.byteLength)
	},
)

it(
	"answers an artifact file by range and by its sha256 as the ETag, as a file download does",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const data = bytesOf(1000)
		const uploaded = await json<{ id: string }>(await uploadFile("data.bin", data))
		const artifact = await json<ArtifactBody>(
			await call("POST", "/v1/artifacts", {
				name: "Ranges",
				files: [{ path: "out/data.bin", file_id: uploaded.id }],
			}),
		)
		const path = `/v1/artifacts/${artifact.id}/versions/1/content?file=out/data.bin`
		const whole = await call("GET", path)
		const etag = whole.headers.get("etag")
		expect([whole.status, whole.headers.get("accept-ranges"), etag]).toEqual([
			200,
			"bytes",
			expect.stringMatching(/^"[0-9a-f]{64}"$/u),
		])
		expect(whole.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''data.bin")
		expect(await bytes(whole)).toEqual(data)
		assert(etag !== null)

		const part = await call("GET", path, undefined, { range: "bytes=10-19" })
		expect([part.status, part.headers.get("content-range")]).toEqual([206, "bytes 10-19/1000"])
		expect(await bytes(part)).toEqual(data.subarray(10, 20))

		const cached = await call("GET", path, undefined, { "if-none-match": etag })
		expect([cached.status, cached.headers.get("etag")]).toEqual([304, etag])

		const stale = await call("GET", path, undefined, {
			range: "bytes=10-19",
			"if-range": `"${"0".repeat(64)}"`,
		})
		expect(stale.status).toBe(200)
		expect((await bytes(stale)).byteLength).toBe(1000)
		const fresh = await call("GET", path, undefined, {
			range: "bytes=-5",
			"if-range": etag,
		})
		expect([fresh.status, fresh.headers.get("content-range")]).toEqual([206, "bytes 995-999/1000"])

		const beyond = await call("GET", path, undefined, { range: "bytes=1000-" })
		expect([beyond.status, beyond.headers.get("content-range")]).toEqual([416, "bytes */1000"])
	},
)
