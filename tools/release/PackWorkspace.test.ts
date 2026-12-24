import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { Schema } from "effect"
import { unpackTar } from "modern-tar"
import { describe, expect, it } from "vitest"
import {
	mapWorkspaceExportTarget,
	packDeterministicTarGz,
	WORKSPACE_PACKAGE_SPECS,
	workspaceRepoRoot,
} from "./PackWorkspace.ts"

const PackageExports = Schema.fromJsonString(
	Schema.Struct({
		exports: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	}),
)

describe("PackWorkspace", () => {
	it.each(WORKSPACE_PACKAGE_SPECS.map((spec) => [spec.dir, spec] as const))(
		"exports from %s only files the packer compiles or copies",
		(dir, spec) => {
			const { exports = {} } = Schema.decodeSync(PackageExports)(
				readFileSync(join(workspaceRepoRoot, dir, "package.json"), "utf8"),
			)
			const packed = [...spec.include, ...(spec.extraAssets ?? [])]
			const unpacked = Object.values({ ...exports, ...spec.extraExports }).filter(
				(target) =>
					!packed.some((path) => target === `./${path}` || target.startsWith(`./${path}/`)),
			)
			expect(unpacked).toEqual([])
		},
	)

	it("maps TypeScript source exports to compiled dist JS and declaration pairs while preserving static assets", () => {
		expect(mapWorkspaceExportTarget("./src/*.ts", "src")).toEqual({
			types: "./dist/*.d.ts",
			default: "./dist/*.js",
		})
		expect(mapWorkspaceExportTarget("./src/styles.css", ".")).toBe("./dist/src/styles.css")
		expect(mapWorkspaceExportTarget("./public/*", ".")).toBe("./public/*")
		expect(mapWorkspaceExportTarget("./test/*.ts", ".")).toEqual({
			types: "./dist/test/*.d.ts",
			default: "./dist/test/*.js",
		})
	})

	it("packs directories deterministically across runs with normalized gzip headers", async () => {
		const dir = await mkdtemp(join(tmpdir(), "checkfu-pack-det-"))
		try {
			await mkdir(join(dir, "dist"), { recursive: true })
			await writeFile(join(dir, "package.json"), '{"name":"@checkfu/example"}\n')
			await writeFile(join(dir, "dist", "index.js"), "export const x = 1\n")
			await writeFile(join(dir, "dist", "index.d.ts"), "export declare const x: 1;\n")

			const first = await packDeterministicTarGz(dir)
			const second = await packDeterministicTarGz(dir)

			expect(Buffer.compare(first, second)).toBe(0)
			expect(createHash("sha256").update(first).digest("hex")).toBe(
				createHash("sha256").update(second).digest("hex"),
			)
			expect(Array.from(first.slice(4, 8))).toEqual([0, 0, 0, 0])
			expect(first[9]).toBe(3)

			const unpacked = await unpackTar(gunzipSync(first))
			expect(unpacked.map((entry) => entry.header.name)).toEqual([
				"package/dist/index.d.ts",
				"package/dist/index.js",
				"package/package.json",
			])
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("orders workspace packages topologically so dependents follow their dependencies", () => {
		const dirs = WORKSPACE_PACKAGE_SPECS.map((spec) => spec.dir)
		expect(dirs.indexOf("packages/sdk")).toBeLessThan(dirs.indexOf("packages/domain"))
		expect(dirs.indexOf("packages/domain")).toBeLessThan(dirs.indexOf("apps/api"))
		expect(dirs.indexOf("apps/api")).toBeLessThan(dirs.indexOf("apps/app"))
		expect(dirs.indexOf("packages/ui")).toBeLessThan(dirs.indexOf("apps/app"))
	})
})
