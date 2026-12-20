import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import { createHash } from "node:crypto"
import { makeTestServer } from "./helpers/CliHarness.ts"

const session = "sess_download"
const file = "/workspace/out/report.bin"
const commit = "c".repeat(40)
const latest = Uint8Array.from({ length: 3 * 1024 * 1024 }, (_, index) => index % 251)
const earlier = Uint8Array.of(1, 2, 3)
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

// Answers the raw endpoint as the server does: the file at the commit asked for, its sha256 as the
// ETag; "/workspace/tampered.bin" names a sha256 its bytes do not have.
const answer = (request: Request): Response | undefined => {
	const url = new URL(request.url)
	if (url.pathname !== `/v1/sessions/${session}/workspace/files/raw`) {
		return undefined
	}
	const path = url.searchParams.get("path")
	if (path === "/workspace/missing.bin") {
		return Response.json(
			{
				type: "error",
				error: { type: "not_found_error", message: "The path is not saved in the workspace." },
			},
			{ status: 404 },
		)
	}
	const bytes = url.searchParams.get("at_commit") === commit ? earlier : latest
	const etag = path === "/workspace/tampered.bin" ? sha256(earlier) : sha256(bytes)
	return new Response(bytes, {
		headers: {
			"content-type": "application/octet-stream",
			"content-length": String(bytes.length),
			etag: `"${etag}"`,
		},
	})
}

it.live(
	"downloads a saved workspace file of any size, checked against its sha256, and as it was at an earlier commit",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const path = yield* Path.Path
				const cli = yield* makeTestServer()
				const root = yield* fs.makeTempDirectoryScoped()
				const download = (target: string, ...extra: ReadonlyArray<string>) =>
					cli.run(
						[
							"sessions:workspace",
							"download-file",
							"--session-id",
							session,
							"-o",
							target,
							...extra,
						],
						{
							fileSystem: NodeFileSystem.layer,
							interceptFetch: (next, request) => {
								const answered = answer(request)
								return answered === undefined ? next(request) : Promise.resolve(answered)
							},
						},
					)
				const big = path.join(root, "latest.bin")
				const whole = yield* download(big, "--path", file)
				expect(whole.exitCode, whole.stderr).toBe(0)
				expect(JSON.parse(whole.stdout)).toEqual({
					session_id: session,
					file,
					path: big,
					size: latest.length,
				})
				expect(Buffer.compare(yield* fs.readFile(big), latest)).toBe(0)

				const older = path.join(root, "older.bin")
				const atCommit = yield* download(older, "--path", file, "--at-commit", commit)
				expect(atCommit.exitCode, atCommit.stderr).toBe(0)
				expect(JSON.parse(atCommit.stdout)).toMatchObject({ at_commit: commit, size: 3 })
				expect([...(yield* fs.readFile(older))]).toEqual([1, 2, 3])

				const exists = yield* download(older, "--path", file)
				expect(exists.errorMessage).toContain(`${older} already exists`)
				const tampered = yield* download(
					path.join(root, "tampered.bin"),
					"--path",
					"/workspace/tampered.bin",
				)
				expect(tampered.errorMessage).toContain("failed integrity verification")
				const missing = yield* download(
					path.join(root, "missing.bin"),
					"--path",
					"/workspace/missing.bin",
				)
				expect(missing.errorMessage).toContain("HTTP 404")
				expect((yield* fs.readDirectory(root)).toSorted()).toEqual(["latest.bin", "older.bin"])
			}),
		).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
)
