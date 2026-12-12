import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { describe, expect, it } from "vitest"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const CANONICAL_OPENAPI_PATH = "openapi.json"

// Consumers that require a tracked regular file at build/deploy time:
// - apps/api/public/openapi.json: Cloudflare Worker static assets (`ApiWorker.ts`) and release packing.
// - apps/docs/openapi.json: Mintlify subpath builds rooted at `/apps/docs`.
const REQUIRED_CONSUMER_COPIES = ["apps/api/public/openapi.json", "apps/docs/openapi.json"] as const

const SKIP_DIRS = new Set([
	".alchemy",
	".git",
	".turbo",
	".wrangler",
	"dist",
	"node_modules",
	"out",
])

const findOpenApiFiles = (dir: string, acc: Array<string> = []): Array<string> => {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (!SKIP_DIRS.has(entry.name)) {
				findOpenApiFiles(join(dir, entry.name), acc)
			}
			continue
		}
		if (entry.name === "openapi.json") {
			acc.push(relative(REPO_ROOT, join(dir, entry.name)).replaceAll("\\", "/"))
		}
	}
	return acc.toSorted()
}

describe("Canonical OpenAPI copies", () => {
	it("tracks only the canonical openapi.json and its required build-time consumer copies", () => {
		const discovered = findOpenApiFiles(REPO_ROOT)
		expect(discovered).toEqual([CANONICAL_OPENAPI_PATH, ...REQUIRED_CONSUMER_COPIES].toSorted())
	})

	it("keeps every remaining openapi.json copy byte-identical to the canonical root file", () => {
		const canonicalPath = resolve(REPO_ROOT, CANONICAL_OPENAPI_PATH)
		const canonicalBytes = readFileSync(canonicalPath)
		expect(canonicalBytes.byteLength).toBeGreaterThan(0)

		for (const relPath of REQUIRED_CONSUMER_COPIES) {
			const copyPath = resolve(REPO_ROOT, relPath)
			const info = statSync(copyPath)
			expect(info.isFile(), `${relPath} must be a regular file`).toBe(true)
			const copyBytes = readFileSync(copyPath)
			expect(
				canonicalBytes.equals(copyBytes),
				`${relPath} must be byte-identical to ${CANONICAL_OPENAPI_PATH}`,
			).toBe(true)
		}
	})
})
