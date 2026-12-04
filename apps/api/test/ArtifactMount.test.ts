import { MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_FILES } from "@checkfu/sdk/Limits"
import {
	ARTIFACT_MOUNT_ROOT,
	MAX_SESSION_ARTIFACTS,
	MAX_SESSION_SKILLS,
	SKILL_MOUNT_ROOT,
} from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeArtifactMount, makeFilesMount } from "../src/Workspace/ArtifactMount.ts"
import type { SessionArtifacts } from "../src/Workspace/SessionArtifacts.ts"
import { makeAssistantReply, makePiDurableTestLayer } from "./helpers/ApiHarness.ts"
import {
	measureMountReads,
	mountReadCases,
	mountReadChunkBytes,
	mountReadFixture,
} from "./helpers/ArtifactMountMeasurements.ts"

const withMountFixtures = async <A, E>(
	sample: Effect.Effect<A, E, Effect.Services<ReturnType<typeof mountReadFixture>>>,
): Promise<A> => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	try {
		return await Effect.runPromise(sample.pipe(Effect.scoped, Effect.provide(layer)))
	} finally {
		await closeAll()
	}
}

const countListings = (read: SessionArtifacts["files"]) => {
	const requested: Array<readonly [string, string | null]> = []
	const returned: Array<number> = []
	let active = 0
	let peak = 0
	const files: SessionArtifacts["files"] = async (path, subtree) => {
		requested.push([path, subtree])
		active++
		peak = Math.max(peak, active)
		try {
			const listing = await read(path, subtree)
			returned.push(listing.length)
			return listing
		} finally {
			active--
		}
	}
	return { files, requested, returned, active: () => active, peak: () => peak }
}

describe("artifact mount", () => {
	it.each(["artifact", "upload"] as const)(
		"preserves range integrity for a mounted %s",
		async (kind) => {
			const parent = kind === "artifact" ? "/mnt/artifacts" : "/mnt/session"
			const child = kind === "artifact" ? "pinned" : "uploads"
			const location = `${parent}/${child}`
			const filePath = kind === "artifact" ? `${child}/data.txt` : "data.txt"
			const size = mountReadChunkBytes + 5
			const expected = new Uint8Array(size).fill(19)
			expected.fill(41, mountReadChunkBytes)
			const asked: Array<readonly [number, number]> = []
			let altered: { readonly offset: number; readonly size: number } | undefined
			const artifacts: SessionArtifacts = {
				mounts: async () => [location],
				files: async () => [{ path: "data.txt", size }],
				read: async (_mount, _file, offset, length) => {
					asked.push([offset, length])
					return altered?.offset === offset
						? new Uint8Array(altered.size)
						: expected.slice(offset, offset + length)
				},
			}
			const mount =
				kind === "artifact"
					? makeArtifactMount(parent, artifacts, 10)
					: makeFilesMount(location, artifacts, 10)
			const full = await mount.readFile(filePath)
			expect(new Uint8Array(await new Response(full?.body).arrayBuffer())).toEqual(expected)
			expect(asked.splice(0)).toEqual([
				[0, mountReadChunkBytes],
				[mountReadChunkBytes, 5],
			])
			for (const returned of [mountReadChunkBytes - 3, 0, mountReadChunkBytes + 2]) {
				altered = { offset: 0, size: returned }
				const first = await mount.readFile(filePath)
				await expect(first?.body.getReader().read()).rejects.toMatchObject({ code: "EIO" })
				expect(asked.splice(0)).toEqual([[0, mountReadChunkBytes]])
			}
			altered = { offset: mountReadChunkBytes, size: 2 }
			const last = await mount.readFile(filePath)
			const reader = last?.body.getReader()
			expect(await reader?.read()).toMatchObject({ value: expected.slice(0, mountReadChunkBytes) })
			await expect(reader?.read()).rejects.toMatchObject({
				code: "EIO",
				message: expect.stringContaining("Expected 5 bytes"),
			})
			expect(asked.splice(0)).toEqual([
				[0, mountReadChunkBytes],
				[mountReadChunkBytes, 5],
			])
			altered = undefined
			const range = await mount.readFile(filePath, { range: { offset: size - 2, length: 10 } })
			expect(new Uint8Array(await new Response(range?.body).arrayBuffer())).toEqual(
				expected.slice(-2),
			)
			expect(asked.splice(0)).toEqual([[size - 2, 2]])
			const eof = await mount.readFile(filePath, { range: { offset: size } })
			expect(await new Response(eof?.body).arrayBuffer()).toHaveProperty("byteLength", 0)
			expect(asked.splice(0)).toEqual(kind === "upload" ? [[size, 0]] : [])
		},
	)

	it("scopes a known upload's stat and read to its own path", async () => {
		const root = "/mnt/session/uploads"
		const queries: Array<readonly [string, string | null]> = []
		const content = new TextEncoder().encode("available")
		const mount = makeFilesMount(
			root,
			{
				mounts: async () => [root],
				files: async (path, subtree) => {
					queries.push([path, subtree])
					if (subtree !== "nested/ready.txt") {
						throw new Error("An unrelated upload could not be checked.")
					}
					return [{ path: subtree, size: content.byteLength }]
				},
				read: async (_mount, _path, offset, length) => content.slice(offset, offset + length),
			},
			100,
		)
		await expect(mount.stat("nested/ready.txt")).resolves.toMatchObject({ size: content.length })
		const file = await mount.readFile("nested/ready.txt")
		expect(await new Response(file?.body).text()).toBe("available")
		expect(queries).toEqual([
			[root, "nested/ready.txt"],
			[root, "nested/ready.txt"],
		])
	})

	it("asks the store only for the range a read pages through", async () => {
		const content = new TextEncoder().encode("x".repeat(1000))
		const asked: Array<readonly [number, number]> = []
		const artifacts: SessionArtifacts = {
			mounts: () => Promise.resolve(["/mnt/artifacts/big"]),
			files: () => Promise.resolve([{ path: "data.txt", size: content.byteLength }]),
			read: (_mount, _path, offset, length) => {
				asked.push([offset, length])
				return Promise.resolve(content.slice(offset, offset + length))
			},
		}
		const mount = makeArtifactMount("/mnt/artifacts", artifacts, 100_000)

		const page = await mount.readFile("big/data.txt", { range: { offset: 900, length: 300 } })
		expect(page?.offset).toBe(900)
		expect(page?.stat.size).toBe(1000)
		expect((await new Response(page?.body).bytes()).byteLength).toBe(100)
		const whole = await mount.readFile("big/data.txt")
		expect((await new Response(whole?.body).bytes()).byteLength).toBe(1000)
		expect(asked).toEqual([
			[900, 100],
			[0, 1000],
		])
	})

	it("reads a file in ranges as it is consumed, so a reader that stops early moves little", async () => {
		const content = new Uint8Array(1024 * 1024).fill(120)
		const asked: Array<readonly [number, number]> = []
		const artifacts: SessionArtifacts = {
			mounts: () => Promise.resolve(["/mnt/artifacts/big"]),
			files: () => Promise.resolve([{ path: "data.txt", size: content.byteLength }]),
			read: (_mount, _path, offset, length) => {
				asked.push([offset, length])
				return Promise.resolve(content.slice(offset, offset + length))
			},
		}
		const mount = makeArtifactMount("/mnt/artifacts", artifacts, 100_000)
		const file = await mount.readFile("big/data.txt", { range: { offset: 10 } })
		const reader = file?.body.getReader()
		const first = await reader?.read()
		await reader?.cancel()
		expect([first?.value?.byteLength, asked]).toEqual([256 * 1024, [[10, 256 * 1024]]])
	})

	it("bounds mounted reads and rechecks access while using the pinned manifest cache", async () => {
		const sample = await withMountFixtures(
			Effect.gen(function* () {
				const fixture = yield* mountReadFixture(MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_FILES)
				const read = (mode: Parameters<typeof fixture.read>[0]) =>
					Effect.promise(() => fixture.read(mode))
				return {
					full: yield* read("full"),
					random: yield* read("random"),
					edge: yield* read("edge"),
					eof: yield* read("eof"),
					cancel: yield* read("cancel"),
					revoke: yield* read("revoke"),
					cancelInFlight: yield* read("cancelInFlight"),
					revokeInFlight: yield* read("revokeInFlight"),
				}
			}),
		)
		const chunks = MAX_ARTIFACT_FILE_BYTES / mountReadChunkBytes
		expect(sample.full.requested).toEqual(
			Array.from({ length: chunks }, (_, index) => [
				index * mountReadChunkBytes,
				mountReadChunkBytes,
			]),
		)
		expect(sample.full).toMatchObject({
			mountLists: 1,
			fileLists: 1,
			pinReads: chunks + 2,
			artifactStateReads: chunks + 1,
			manifestLoads: 1,
			blobReads: chunks,
			requestedBytes: MAX_ARTIFACT_FILE_BYTES,
			returnedBytes: MAX_ARTIFACT_FILE_BYTES,
			consumedBytes: MAX_ARTIFACT_FILE_BYTES,
		})
		expect(sample.random.requested).toEqual([[MAX_ARTIFACT_FILE_BYTES / 2 + 17, 4096]])
		expect(sample.random).toMatchObject({
			pinReads: 3,
			artifactStateReads: 2,
			manifestLoads: 0,
			blobReads: 1,
			consumedBytes: 4096,
		})
		expect(sample.edge.requested).toEqual([
			[mountReadChunkBytes - 8, mountReadChunkBytes],
			[2 * mountReadChunkBytes - 8, 24],
		])
		expect(sample.edge.consumedBytes).toBe(mountReadChunkBytes + 24)
		expect(sample.eof).toMatchObject({
			requested: [],
			consumedBytes: 0,
			firstByteMs: null,
			blobReads: 0,
		})
		expect(sample.cancel).toMatchObject({
			requested: [[0, mountReadChunkBytes]],
			consumedBytes: mountReadChunkBytes,
			pinReads: 3,
			blobReads: 1,
		})
		expect(sample.revoke).toMatchObject({
			requested: [
				[0, mountReadChunkBytes],
				[mountReadChunkBytes, mountReadChunkBytes],
			],
			consumedBytes: mountReadChunkBytes,
			pinReads: 4,
			artifactStateReads: 2,
			blobReads: 1,
			revoked: true,
		})
		expect(sample.cancelInFlight).toMatchObject({
			requested: [
				[0, mountReadChunkBytes],
				[mountReadChunkBytes, mountReadChunkBytes],
			],
			consumedBytes: mountReadChunkBytes,
			blobReads: 2,
			returnedBytes: 2 * mountReadChunkBytes,
		})
		expect(sample.revokeInFlight).toMatchObject({
			requested: [
				[0, mountReadChunkBytes],
				[mountReadChunkBytes, mountReadChunkBytes],
				[2 * mountReadChunkBytes, mountReadChunkBytes],
			],
			consumedBytes: 2 * mountReadChunkBytes,
			blobReads: 2,
			returnedBytes: 2 * mountReadChunkBytes,
			revoked: true,
		})
		for (const read of Object.values(sample)) {
			expect(read.peakBufferedBytes).toBeLessThanOrEqual(mountReadChunkBytes)
		}
	}, 15_000)

	it.runIf(process.env["CHECKFU_MEASURE_ARTIFACT_MOUNT"] === "1")(
		"measures mounted reads",
		async () => {
			await withMountFixtures(
				Effect.gen(function* () {
					for (const measurement of mountReadCases) {
						const samples = yield* measureMountReads(measurement)
						for (const sample of samples) {
							process.stdout.write(`${JSON.stringify(sample)}\n`)
						}
					}
				}),
			)
		},
		30_000,
	)

	it("shares the recursive limit across all mounted manifests", async () => {
		const seen: Array<string> = []
		const mount = makeArtifactMount(
			"/mnt/artifacts",
			{
				mounts: async () => ["a", "b", "c"].map((name) => `/mnt/artifacts/${name}`),
				files: async (name) => {
					seen.push(name)
					return [
						{ path: "dir/x", size: 1 },
						{ path: "dir/y", size: 1 },
					]
				},
				read: async () => null,
			},
			20,
		)
		await expect(mount.readdir("", { recursive: true, limit: 8 })).rejects.toThrow(
			"More than 8 entries",
		)
		expect(seen).toEqual(["/mnt/artifacts/a", "/mnt/artifacts/b"])
		expect(await mount.readdir("", { recursive: true, limit: 12 })).toHaveLength(12)
	})

	it.each([
		{ root: ARTIFACT_MOUNT_ROOT, limit: MAX_SESSION_ARTIFACTS, file: "object.txt" },
		{ root: SKILL_MOUNT_ROOT, limit: MAX_SESSION_SKILLS, file: "SKILL.md" },
	])(
		"lists $root at its mount limit with one manifest in flight",
		async ({ root, limit, file }) => {
			const names = Array.from({ length: limit }, (_, index) => `mount-${limit - index}`)
			const paths = names.map((name) => `${root}/${name}`)
			const probe = countListings(async () => [{ path: file, size: 1 }])
			let inventories = 0
			const mount = makeArtifactMount(
				root,
				{
					mounts: async () => {
						inventories++
						return paths
					},
					files: probe.files,
					read: async () => {
						throw new Error("A listing requested file bytes.")
					},
				},
				limit * 2,
			)
			expect((await mount.readdir(""))?.map(({ name }) => name)).toEqual(names)
			expect(probe.requested).toEqual([])
			expect(inventories).toBe(1)
			expect((await mount.readdir("", { recursive: true }))?.map(({ name }) => name)).toEqual([
				...names,
				...names.map((name) => `${name}/${file}`),
			])
			expect(probe.requested).toEqual(paths.map((path) => [path, null]))
			expect(probe.returned).toEqual(paths.map(() => 1))
			expect(probe.peak()).toBe(1)
			expect(probe.active()).toBe(0)
			expect(inventories).toBe(2)
		},
	)

	it("stops a dense listing before the next manifest and checks empty mounts at exact fit", async () => {
		const root = ARTIFACT_MOUNT_ROOT
		const paths = ["dense", "empty-1", "empty-2"].map((name) => `${root}/${name}`)
		const manifest = Array.from({ length: MAX_ARTIFACT_FILES }, (_, index) => ({
			path: `file-${index}.txt`,
			size: 1,
		}))
		const probe = countListings(async (path) => (path === paths[0] ? manifest : []))
		const exact = paths.length + manifest.length
		const mount = makeArtifactMount(
			root,
			{ mounts: async () => paths, files: probe.files, read: async () => null },
			exact,
		)
		await expect(mount.readdir("", { recursive: true, limit: exact - 1 })).rejects.toMatchObject({
			code: "EIO",
		})
		expect(probe.requested.splice(0)).toEqual([[paths[0], null]])
		expect(probe.returned.splice(0)).toEqual([MAX_ARTIFACT_FILES])
		expect(await mount.readdir("", { recursive: true })).toHaveLength(exact)
		expect(probe.requested).toEqual(paths.map((path) => [path, null]))
		expect(probe.returned).toEqual([MAX_ARTIFACT_FILES, 0, 0])
		expect(probe.peak()).toBe(1)
		expect(probe.active()).toBe(0)
	})

	it.each(["failure", "abort", "revocation"] as const)(
		"waits for the first manifest before reading the next after %s",
		async (mode) => {
			const root = ARTIFACT_MOUNT_ROOT
			const first = `${root}/first`
			const second = `${root}/second`
			const third = `${root}/third`
			const entered = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const stopped = new AbortController()
			const refused = new Error("Pinned manifest unavailable.")
			const available = new Set([first, second, third])
			const probe = countListings(async (path) => {
				if (path === first) {
					entered.resolve()
					await release.promise
					stopped.signal.throwIfAborted()
					if (mode === "failure") {
						throw refused
					}
				}
				return available.has(path) ? [{ path: "folder/entry.txt", size: 1 }] : []
			})
			const mount = makeArtifactMount(
				root,
				{ mounts: async () => [first, second, third], files: probe.files, read: async () => null },
				20,
			)
			const listing = mount.readdir("", { recursive: true })
			try {
				await entered.promise
				expect(probe.requested).toEqual([[first, null]])
				expect(probe.active()).toBe(1)
				if (mode === "revocation") {
					available.delete(second)
					release.resolve()
					expect((await listing)?.map(({ name }) => name)).toEqual([
						"first",
						"second",
						"third",
						"first/folder",
						"first/folder/entry.txt",
						"third/folder",
						"third/folder/entry.txt",
					])
					expect(probe.requested).toEqual([first, second, third].map((path) => [path, null]))
					expect(probe.returned).toEqual([1, 0, 1])
				} else {
					if (mode === "abort") {
						stopped.abort()
					}
					release.resolve()
					await expect(listing).rejects.toBe(mode === "abort" ? stopped.signal.reason : refused)
					expect(probe.requested).toEqual([[first, null]])
					expect(probe.returned).toEqual([])
				}
				expect(probe.active()).toBe(0)
				expect(probe.peak()).toBe(1)
			} finally {
				release.resolve()
				await listing.catch(() => undefined)
			}
		},
	)

	it("lists a directory's children without walking its subtrees, and refuses a walk past the limit", async () => {
		const deep = Array.from({ length: 1000 }, (_, file) => ({
			path: `${Array.from({ length: 120 }, (_unused, level) => `d${level}`).join("/")}/f${file}.txt`,
			size: 1,
		}))
		const listed = (files: ReadonlyArray<{ readonly path: string; readonly size: number }>) =>
			makeArtifactMount(
				"/mnt/artifacts",
				{
					mounts: () => Promise.resolve(["/mnt/artifacts/data"]),
					files: () => Promise.resolve(files),
					read: () => Promise.resolve(new Uint8Array()),
				},
				2000,
			)
		const mount = listed([...deep, { path: "top.txt", size: 3 }])
		expect((await mount.readdir("data", {}))?.map(({ name }) => name)).toEqual(["d0", "top.txt"])
		expect(
			(await mount.readdir("data/d0/d1", { recursive: true }))?.filter(({ name }) =>
				name.endsWith(".txt"),
			).length,
		).toBe(1000)
		const wide = Array.from({ length: 2001 }, (_, file) => ({ path: `f${file}`, size: 1 }))
		await expect(listed(wide).readdir("data", { recursive: true })).rejects.toThrow(
			"entries to list",
		)
	})

	it("keeps first-seen order at each depth and uses the last entry kind for a colliding path", async () => {
		const files = [
			{ path: "a/shared/first", size: 1 },
			{ path: "z/other", size: 2 },
			{ path: "a", size: 7 },
			{ path: "a/shared/second", size: 3 },
			{ path: "end/child", size: 4 },
			{ path: "end", size: 9 },
		]
		const mount = makeArtifactMount(
			"/mnt/artifacts",
			{
				mounts: async () => ["/mnt/artifacts/data"],
				files: async () => files,
				read: async () => null,
			},
			8,
		)
		const entries = await mount.readdir("data", { recursive: true })
		expect(entries?.map(({ name, type, size, mode }) => [name, type, size, mode])).toEqual([
			["a", "dir", 0, 0o555],
			["z", "dir", 0, 0o555],
			["end", "file", 9, 0o444],
			["a/shared", "dir", 0, 0o555],
			["z/other", "file", 2, 0o444],
			["end/child", "file", 4, 0o444],
			["a/shared/first", "file", 1, 0o444],
			["a/shared/second", "file", 3, 0o444],
		])
		await expect(mount.readdir("data", { recursive: true, limit: 7 })).rejects.toThrow(
			"More than 7 entries",
		)
	})
})
