import { expect, it } from "vitest"
import { MAX_MEMORY_CONTENT_BYTES } from "@checkfu/domain/Memory"
import { MAX_TOOL_ARTIFACT_FILES } from "../../src/Workspace/SessionArtifactTool.ts"
import { MAX_OUTPUT_ENTRIES } from "../../src/Workspace/SessionOutputs.ts"
import { TEST_OUTPUT_BUDGET_BYTES } from "./StoredCaptureFixture.ts"
import type {
	MemoryDirectoriesSample,
	MemoryRangeSample,
	StoredBudgetSample,
	StoredCaptureSample,
} from "./StoredCaptureFixture.ts"
import { parseResponseJson, startAlchemyDev } from "./WorkerdStack.ts"

const fixture = {
	config: "apps/api/test/workerd/StoredCaptureFixture.stack.ts",
	stack: "StoredCaptureFixture",
	worker: "StoredCaptureTestWorker",
}

it("preserves mounted Memory mkdir outcomes through the native Workspace", async () => {
	const localOnly = "http://127.0.0.1:1"
	const worker = await startAlchemyDev(localOnly, localOnly, undefined, { fixture })
	try {
		const path = "/memory-directories"
		const response = await fetch(`${worker.baseUrl}${path}`, {
			signal: AbortSignal.timeout(90_000),
		})
		const raw = await response.text()
		expect(response.status, raw).toBe(200)
		const sample = parseResponseJson<MemoryDirectoriesSample>("GET", path, response.status, raw)
		expect(sample).toEqual({
			outcomes: [
				{
					root: "ok",
					file: "EEXIST",
					belowFile: "ENOTDIR",
					directory: "EEXIST",
					missing: "ok",
					similar: "ok",
				},
				{
					root: "ok",
					file: "EEXIST",
					belowFile: "ENOTDIR",
					directory: "ok",
					missing: "ok",
					similar: "ok",
				},
			],
			revoked: "EROFS",
			uncreated: null,
			writes: 0,
			receiptWrites: 0,
		})
	} finally {
		await worker.stop()
	}
}, 180_000)

it("passes only the requested Memory bytes through the native Workspace", async () => {
	const localOnly = "http://127.0.0.1:1"
	const worker = await startAlchemyDev(localOnly, localOnly, undefined, { fixture })
	try {
		const path = "/memory-range"
		const response = await fetch(`${worker.baseUrl}${path}`, {
			signal: AbortSignal.timeout(90_000),
		})
		const raw = await response.text()
		expect(response.status, raw).toBe(200)
		const sample = parseResponseJson<MemoryRangeSample>("GET", path, response.status, raw)
		const size = MAX_MEMORY_CONTENT_BYTES
		expect(sample).toEqual({
			ownerRequests: [
				{ path: "/large.md", range: { offset: size - 1, length: 1 } },
				{ path: "/large.md", range: { offset: size - 3, length: 2 } },
				{ path: "/large.md", range: { offset: 3, length: 0 } },
				{ path: "/large.md", range: { offset: size + 1, length: 1 } },
				{ path: "/missing.md", range: { offset: size + 1, length: 1 } },
				{ path: "/busy.md", range: { offset: size + 1, length: 1 } },
				{ path: "/large.md", range: { offset: size - 1, length: 1 } },
			],
			tail: [0xa9],
			middle: [0x61, 0xc3],
			zero: [],
			past: [],
			missing: "ENOENT",
			busy: "EIO",
			emitted: { offset: size - 1, size, mtime: 42, bytes: [0xa9] },
		})
	} finally {
		await worker.stop()
	}
}, 180_000)

it.runIf(process.env.CHECKFU_MEASURE_STORED_CAPTURE === "1")(
	"measures stored capture enumeration and the provider's pending row overhead",
	async () => {
		const localOnly = "http://127.0.0.1:1"
		const worker = await startAlchemyDev(localOnly, localOnly, undefined, { fixture })
		try {
			const limits = [MAX_OUTPUT_ENTRIES + 1, 8 * MAX_TOOL_ARTIFACT_FILES + 1]
			for (const [budget, limit] of limits.entries()) {
				const sample = async (scale: number, pending = 0) => {
					const width = Math.floor(limit * scale)
					const path = `/${budget}/${width}/${pending}`
					const response = await fetch(`${worker.baseUrl}${path}`, {
						signal: AbortSignal.timeout(90_000),
					})
					const raw = await response.text()
					expect(response.status, raw).toBe(200)
					const measured = parseResponseJson<StoredCaptureSample>("GET", path, response.status, raw)
					process.stdout.write(`${JSON.stringify({ limit, ...measured })}\n`)
					expect(measured.baseline.fetchedRows).toBe(width + 5)
					expect(measured.baseline.count).toBe(Math.min(width + 5 + pending, limit))
					expect(measured.baseline.stats).toBeLessThanOrEqual(limit + 1)
					expect(measured.paged.count).toBe(Math.min(width + 4 + pending, limit))
					expect(measured.paged.fetchedRows).toBe(Math.min(width + 4, limit + pending * 2))
					return measured
				}
				const narrow = await sample(0.5)
				const wide = await sample(2)
				const larger = await sample(8)
				expect(narrow.first).toEqual([
					{ path: "a-directory", type: "dir", size: 0 },
					{ path: "a-directory/inside", type: "file", size: 6 },
					{ path: "b-hard-link-target", type: "other", size: 4 },
					{ path: "c-hard-link", type: "other", size: 4 },
					{ path: "d-symlink", type: "symlink", size: 0 },
				])
				expect(wide.first).toEqual(narrow.first)
				expect(larger.first).toEqual(wide.first)
				if (budget !== 0) {
					continue
				}
				const roomForPending = await sample(0.5, 32)
				expect(roomForPending.baseline.pending).toBe(32)
				expect(roomForPending.last).toEqual({ path: "aa-pending-031", type: "file", size: 7 })
				for (const pending of [32, 128]) {
					const dirty = await sample(2, pending)
					expect(dirty.baseline.pending).toBe(0)
					expect(dirty.paged.first).toEqual(["a-directory", "aa-pending-000"])
				}
			}
		} finally {
			await worker.stop()
		}
	},
	360_000,
)

it("skips stored files using their current size before transferring bytes", async () => {
	const localOnly = "http://127.0.0.1:1"
	const worker = await startAlchemyDev(localOnly, localOnly, undefined, {
		fixture: {
			config: "apps/api/test/workerd/StoredCaptureFixture.stack.ts",
			stack: "StoredCaptureFixture",
			worker: "StoredCaptureTestWorker",
		},
	})
	try {
		const path = "/output-budget"
		const response = await fetch(worker.baseUrl + path)
		const raw = await response.text()
		expect(response.status, raw).toBe(200)
		const result = parseResponseJson<StoredBudgetSample>("GET", path, response.status, raw)
		expect(result.listing).toMatchObject({
			ok: true,
			files: [
				{ path: "empty.txt", size: 0 },
				{ path: "exact.txt", size: TEST_OUTPUT_BUDGET_BYTES },
				{ path: "shrunk.txt", size: 5 },
			],
			skipped: [
				{ path: "grown.txt", reason: "Larger than " + TEST_OUTPUT_BUDGET_BYTES + " bytes." },
				{ path: "large.txt", reason: "Larger than " + TEST_OUTPUT_BUDGET_BYTES + " bytes." },
			],
		})
		expect(result.reads).toEqual([
			{ path: "/budget/empty.txt", bytes: 0 },
			{ path: "/budget/exact.txt", bytes: TEST_OUTPUT_BUDGET_BYTES },
			{ path: "/budget/shrunk.txt", bytes: 5 },
		])
	} finally {
		await worker.stop()
	}
}, 240_000)
