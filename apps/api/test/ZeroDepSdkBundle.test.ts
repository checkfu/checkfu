import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"

const decodeMeta = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			inputs: Schema.Record(Schema.String, Schema.Json),
		}),
	),
)

describe("@checkfu/sdk/lite zero-Effect bundle invariant", () => {
	it("bundles packages/sdk/src/ZeroDep.ts with ZERO Effect modules under 150 KiB", () => {
		const entry = fileURLToPath(new URL("../../../packages/sdk/src/ZeroDep.ts", import.meta.url))
		const dir = mkdtempSync(join(tmpdir(), "checkfu-sdk-lite-"))
		const outfile = join(dir, "bundle.mjs")
		const metafile = join(dir, "meta.json")
		try {
			execFileSync(
				"bun",
				[
					"build",
					"--target=browser",
					"--format=esm",
					`--outfile=${outfile}`,
					`--metafile=${metafile}`,
					entry,
				],
				{ stdio: "pipe", timeout: 30_000 },
			)
			const meta = decodeMeta(readFileSync(metafile, "utf8"))
			const effectModules = Object.keys(meta.inputs).filter(
				(path) => path.includes("/effect/") || path.includes("node_modules/effect"),
			)
			expect(effectModules).toEqual([])
			const bundleBytes = readFileSync(outfile).byteLength
			expect(bundleBytes).toBeGreaterThan(0)
			expect(bundleBytes).toBeLessThan(150 * 1024)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
