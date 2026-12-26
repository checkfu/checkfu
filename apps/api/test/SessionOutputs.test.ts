import { describe, expect, it } from "@effect/vitest"
import { sha256Hex } from "../src/Sha256Hex.ts"
import {
	MAX_OUTPUT_FILE_BYTES,
	MAX_OUTPUT_ENTRIES,
	MAX_OUTPUT_FILES,
	MAX_OUTPUT_READ_BATCH_BYTES,
	makeSessionOutputs,
} from "../src/Workspace/SessionOutputs.ts"

type Files = Parameters<typeof makeSessionOutputs>[0]

/** Outputs whose files are hashed, and read in ranges, by reading them, unless a test says how. */
const outputsOf = (
	files: Pick<Files, "list" | "read"> & Partial<Files>,
	options?: Parameters<typeof makeSessionOutputs>[1],
) =>
	makeSessionOutputs(
		{
			hash: async (path, limit) => {
				const bytes = await files.read(path, limit + 1)
				return bytes.byteLength > limit
					? "too_large"
					: { size: bytes.byteLength, sha256: await sha256Hex(bytes) }
			},
			readRange: async (path, offset, length) =>
				(await files.read(path, offset + length)).subarray(offset),
			...files,
		},
		options,
	)

const workspace = () => {
	const reads: Array<string> = []
	const outputs = outputsOf({
		list: () => Promise.resolve([]),
		read: (file) => {
			reads.push(file)
			return Promise.resolve(new Uint8Array(0))
		},
	})
	return { reads, outputs }
}

describe("A session's outputs reader", () => {
	it("reads a path inside the outputs directory", async () => {
		const { reads, outputs } = workspace()
		await outputs.read([
			{ path: "report.md", size: 0 },
			{ path: "data/totals.csv", size: 0 },
		])
		expect(reads).toEqual(["report.md", "data/totals.csv"])
	})

	it.each(["../../../workspace/notes.md", "data/../../secret", "/etc/passwd", "./a.txt", ""])(
		"refuses %j without reading anything",
		async (path) => {
			const { reads, outputs } = workspace()
			await expect(
				outputs.read([
					{ path: "report.md", size: 0 },
					{ path, size: 0 },
				]),
			).rejects.toThrow("is not a path in the outputs directory")
			expect(reads).toEqual([])
		},
	)

	it("saves the regular files and skips, by name, what is not one or is not allowed", async () => {
		const reads: Array<string> = []
		const outputs = outputsOf({
			list: async () => [
				{ path: "report.md", type: "file" },
				{ path: "data", type: "dir" },
				{ path: "link", type: "symlink" },
				{ path: "bad\u0001name", type: "file" },
			],
			read: async (path) => {
				reads.push(path)
				return new Uint8Array(2)
			},
		})
		expect(await outputs.list()).toEqual({
			ok: true,
			files: [{ path: "report.md", size: 2, sha256: expect.any(String) }],
			skipped: [
				{ path: "link", reason: "Not a regular file." },
				{ path: "bad?name", reason: expect.stringContaining("Rename it to save it.") },
			],
		})
		expect(reads).toEqual(["report.md"])
	})

	it("skips only the file over the per-file limit and the one that changed, with no aggregate cap", async () => {
		const maxFileBytes = 1024
		const sizes = new Map(
			Object.entries({
				a: maxFileBytes,
				b: maxFileBytes + 1,
				c: maxFileBytes,
				d: maxFileBytes,
				e: maxFileBytes,
				f: maxFileBytes,
				g: 0,
			}),
		)
		const outputs = outputsOf(
			{
				list: async () => [...sizes.keys(), "gone"].map((path) => ({ path, type: "file" })),
				read: async (path, limit) =>
					path === "gone"
						? Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" }))
						: new Uint8Array(Math.min(sizes.get(path) ?? 0, limit)),
			},
			{ maxFileBytes },
		)
		const result = await outputs.list()
		expect(result.ok && result.files.map(({ path }) => path)).toEqual([
			"a",
			"c",
			"d",
			"e",
			"f",
			"g",
		])
		expect(result.ok && result.skipped).toEqual([
			{ path: "b", reason: `Larger than ${maxFileBytes} bytes.` },
			{ path: "gone", reason: "Changed while it was being read." },
		])
	})

	it("copies no file bytes when every inspected output exceeds its budget", async () => {
		const paths = Array.from(
			{ length: MAX_OUTPUT_FILES },
			(_, index) => "oversized-" + index.toString().padStart(3, "0"),
		)
		const observed: Array<string> = []
		const outputs = outputsOf({
			list: async () => paths.map((path) => ({ path, type: "file" })),
			hash: async (path, limit) => {
				observed.push(path)
				expect(limit).toBe(MAX_OUTPUT_FILE_BYTES)
				return "too_large"
			},
			read: async () => {
				throw new Error("Oversized files should not transfer a prefix.")
			},
		})
		expect(await outputs.list()).toEqual({
			ok: true,
			files: [],
			skipped: paths.map((path) => ({
				path,
				reason: "Larger than " + MAX_OUTPUT_FILE_BYTES + " bytes.",
			})),
		})
		expect(observed).toEqual(paths)
	})

	it("saves the first files up to the cap in path order and names the rest as skipped", async () => {
		const paths = Array.from(
			{ length: MAX_OUTPUT_FILES + 100 },
			(_, index) => `f${index.toString().padStart(4, "0")}`,
		)
		const outputs = outputsOf({
			list: async () => paths.toReversed().map((path) => ({ path, type: "file" })),
			read: async () => new Uint8Array([1]),
		})
		const result = await outputs.list()
		expect(result.ok).toBe(true)
		expect(result.ok && result.files.map(({ path }) => path)).toEqual(
			paths.slice(0, MAX_OUTPUT_FILES),
		)
		expect(result.ok && result.skipped).toEqual(
			paths.slice(MAX_OUTPUT_FILES).map((path) => ({
				path,
				reason: `Past the first ${MAX_OUTPUT_FILES} files, in path order.`,
			})),
		)
	})

	it("counts the files past the cap in one line when there are too many to name, and looks at the first entries of a huge directory", async () => {
		const many = Array.from({ length: MAX_OUTPUT_ENTRIES + 5 }, (_, index) => ({
			path: `f${index.toString().padStart(5, "0")}`,
			type: "file" as const,
		}))
		const outputs = outputsOf({
			list: async (limit) => many.slice(0, limit),
			read: async () => new Uint8Array([1]),
		})
		const result = await outputs.list()
		expect(result.ok && result.files).toHaveLength(MAX_OUTPUT_FILES)
		expect(result.ok && result.skipped).toEqual([
			{
				path: "/mnt/session/outputs",
				reason: `More than ${MAX_OUTPUT_ENTRIES} files and directories; only the first ${MAX_OUTPUT_ENTRIES} were looked at.`,
			},
			{
				path: "/mnt/session/outputs",
				reason: `${MAX_OUTPUT_ENTRIES - MAX_OUTPUT_FILES} files past the first ${MAX_OUTPUT_FILES}, in path order, were not saved.`,
			},
		])
	})

	it("allows files up to the 100 MiB per-file limit via hash and streams byte ranges within the batch cap", async () => {
		const observedRanges: Array<{ path: string; offset: number; length: number }> = []
		const outputs = outputsOf({
			list: async () => [
				{ path: "huge.bin", type: "file" },
				{ path: "too-big.bin", type: "file" },
			],
			hash: async (path, limit) =>
				path === "too-big.bin" ? "too_large" : { size: limit, sha256: "a".repeat(64) },
			read: async () => {
				throw new Error("Should use readRange for ranged reads.")
			},
			readRange: async (path, offset, length) => {
				observedRanges.push({ path, offset, length })
				return new Uint8Array(length).fill(offset & 0xff)
			},
		})
		const result = await outputs.list()
		expect(result).toEqual({
			ok: true,
			files: [{ path: "huge.bin", size: MAX_OUTPUT_FILE_BYTES, sha256: "a".repeat(64) }],
			skipped: [{ path: "too-big.bin", reason: `Larger than ${MAX_OUTPUT_FILE_BYTES} bytes.` }],
		})
		const chunks = await outputs.read([
			{ path: "huge.bin", size: MAX_OUTPUT_FILE_BYTES, offset: 0, length: 1024 },
			{ path: "huge.bin", size: MAX_OUTPUT_FILE_BYTES, offset: 1024, length: 2048 },
		])
		expect(chunks.map(({ bytes }) => bytes.byteLength)).toEqual([1024, 2048])
		expect(observedRanges).toEqual([
			{ path: "huge.bin", offset: 0, length: 1024 },
			{ path: "huge.bin", offset: 1024, length: 2048 },
		])
		await expect(
			outputs.read([
				{
					path: "huge.bin",
					size: MAX_OUTPUT_FILE_BYTES,
					offset: 0,
					length: MAX_OUTPUT_READ_BATCH_BYTES + 1,
				},
			]),
		).rejects.toThrow("Output read exceeds the capture limits.")
	})

	it("shows a path it cannot allow in a short printable form", async () => {
		const outputs = outputsOf({
			list: async () => [{ path: `\u0000\u0085${"x".repeat(600)}`, type: "file" }],
			read: async () => new Uint8Array(0),
		})
		const result = await outputs.list()
		expect(result.ok && result.skipped).toEqual([
			{ path: `??${"x".repeat(126)}`, reason: expect.stringContaining("Rename it to save it.") },
		])
	})

	it("reports a pruned output directory while saving its sibling", async () => {
		const reads: Array<string> = []
		const directory = ["a".repeat(200), "b".repeat(200), "c".repeat(120)].join("/")
		const outputs = outputsOf({
			list: async () => [
				{ path: directory, type: "pruned_directory" },
				{ path: "report.txt", type: "file" },
			],
			read: async (path) => {
				reads.push(path)
				return new Uint8Array(1)
			},
		})
		expect(await outputs.list()).toMatchObject({
			ok: true,
			files: [{ path: "report.txt" }],
			skipped: [
				{ path: "a".repeat(128), reason: "Directory path too long. Its contents were skipped." },
			],
		})
		expect(reads).toEqual(["report.txt"])
	})

	it("reads the files after one that is gone or has changed size", async () => {
		const outputs = outputsOf({
			list: async () => [],
			read: async (path) =>
				path === "gone"
					? Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" }))
					: new Uint8Array(path === "grew" ? 5 : 3),
		})
		expect(
			(
				await outputs.read([
					{ path: "gone", size: 3 },
					{ path: "grew", size: 3 },
					{ path: "kept", size: 3 },
				])
			).map(({ path }) => path),
		).toEqual(["kept"])
	})

	it.each([2, 4])("discards a %i-byte reread of a 3-byte file", async (size) => {
		const limits: Array<number> = []
		const outputs = outputsOf({
			list: async () => [],
			read: async (_, limit) => {
				limits.push(limit)
				return new Uint8Array(size)
			},
		})
		expect(await outputs.read([{ path: "report.md", size: 3 }])).toEqual([])
		expect(limits).toEqual([4])
	})
})
