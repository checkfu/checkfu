import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { WORKER_LIMITS } from "./workerd/BundleBudget.ts"

const bundleBytes = (entryRelativeToApi: string): number => {
	const outDir = mkdtempSync(join(tmpdir(), "checkfu-lean-bundle-"))
	try {
		const entry = resolve(import.meta.dirname, "..", entryRelativeToApi)
		const outFile = join(outDir, "bundle.js")
		execFileSync(
			"bun",
			["build", entry, "--target=browser", "--format=esm", "--minify", `--outfile=${outFile}`],
			{ stdio: "pipe" },
		)
		return statSync(outFile).size
	} finally {
		rmSync(outDir, { recursive: true, force: true })
	}
}

describe("Lean SQLite DO worker closures", () => {
	it("keeps TenantStore closure far under the 400 KiB TenantWorker budget", () => {
		const bytes = bundleBytes("src/Tenant/TenantStore.ts")
		expect(bytes).toBeGreaterThan(0)
		expect(bytes).toBeLessThan(WORKER_LIMITS.tenantWorkerBytes)
	})

	it("keeps RepoStore closure far under the 300 KiB RepoWorker budget", () => {
		const bytes = bundleBytes("src/Repo/RepoStore.ts")
		expect(bytes).toBeGreaterThan(0)
		expect(bytes).toBeLessThan(WORKER_LIMITS.repoWorkerBytes)
	})
})
