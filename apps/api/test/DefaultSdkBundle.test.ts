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

describe("@checkfu/sdk default entry bundle", () => {
	it("bundles packages/sdk/src/index.ts from the SDK's own modules alone, under 256 KiB minified", () => {
		const sdkSource = fileURLToPath(new URL("../../../packages/sdk/src/", import.meta.url))
		const entry = join(sdkSource, "index.ts")
		const dir = mkdtempSync(join(tmpdir(), "checkfu-sdk-default-"))
		const outfile = join(dir, "bundle.mjs")
		const metafile = join(dir, "meta.json")
		try {
			execFileSync(
				"bun",
				[
					"build",
					"--target=browser",
					"--format=esm",
					"--minify",
					`--outfile=${outfile}`,
					`--metafile=${metafile}`,
					entry,
				],
				{ stdio: "pipe", timeout: 30_000 },
			)
			const meta = decodeMeta(readFileSync(metafile, "utf8"))
			const inputs = Object.keys(meta.inputs)
			expect(inputs.length).toBeGreaterThan(1)
			expect(inputs.filter((path) => !join(process.cwd(), path).startsWith(sdkSource))).toEqual([])
			const bundleBytes = readFileSync(outfile).byteLength
			expect(bundleBytes).toBeGreaterThan(0)
			expect(bundleBytes).toBeLessThan(256 * 1024)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
