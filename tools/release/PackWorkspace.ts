import * as Schema from "effect/Schema"
import { packTar } from "modern-tar"
import type { TarEntry } from "modern-tar"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"

export const workspaceRepoRoot = fileURLToPath(new URL("../../", import.meta.url))
export const defaultWorkspacePackDir = join(workspaceRepoRoot, "dist", "workspace-packages")

interface WorkspacePackageSpec {
	readonly dir: string
	readonly rootDir: string
	readonly compiler?: "tsrs"
	readonly include: ReadonlyArray<string>
	readonly extraAssets?: ReadonlyArray<string>
	readonly extraExports?: Readonly<Record<string, string>>
}

/**
 * Topological order of publishable workspace packages. Every `workspace:*` dependency
 * of an entry appears earlier in this list so its content-addressed URL is known before
 * dependents are packed.
 */
export const WORKSPACE_PACKAGE_SPECS: ReadonlyArray<WorkspacePackageSpec> = [
	// TypeScript 7.0.2 can reorder the SDK’s declared HTTP unions between builds.
	{ dir: "packages/sdk", rootDir: "src", include: ["src"], compiler: "tsrs" },
	{ dir: "packages/snapshots", rootDir: "src", include: ["src"] },
	{ dir: "packages/ui", rootDir: "src", include: ["src"] },
	{ dir: "packages/authoring", rootDir: "src", include: ["src"] },
	{ dir: "apps/mcp", rootDir: "src", include: ["src"] },
	{ dir: "packages/domain", rootDir: "src", include: ["src"] },
	{
		dir: "apps/api",
		rootDir: ".",
		include: ["src", "persisted", "test/persisted"],
		extraAssets: ["public"],
		extraExports: {
			"./persisted/*": "./persisted/*.ts",
			"./test/persisted/*": "./test/persisted/*.ts",
			"./public/*": "./public/*",
		},
	},
	{ dir: "apps/app", rootDir: ".", include: ["src", "session-scope.ts"] },
]

const RootManifest = Schema.fromJsonString(
	Schema.Struct({
		workspaces: Schema.optionalKey(
			Schema.Struct({
				catalog: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
				catalogs: Schema.optionalKey(
					Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
				),
			}),
		),
	}),
)

const PackageManifest = Schema.fromJsonString(
	Schema.Struct({
		name: Schema.String,
		license: Schema.optionalKey(Schema.String),
		type: Schema.optionalKey(Schema.String),
		sideEffects: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Array(Schema.String)])),
		exports: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	}),
)

const TsconfigSnippet = Schema.fromJsonString(
	Schema.Struct({
		compilerOptions: Schema.optionalKey(
			Schema.Struct({
				types: Schema.optionalKey(Schema.Array(Schema.String)),
			}),
		),
	}),
)

export interface PackedWorkspaceArtifact {
	readonly name: string
	readonly version: string
	readonly filename: string
	readonly key: string
	readonly file: string
	readonly sha256: string
	readonly integrity: string
	readonly url: string
}

export interface PackedWorkspaceManifest {
	readonly commit: string
	readonly packages: Readonly<Record<string, PackedWorkspaceArtifact>>
}

const stripJsonComments = (text: string): string =>
	text
		.replaceAll(/^\s*\/\/.*$/gmu, "")
		.replaceAll(/\/\*[\s\S]*?\*\//gu, "")
		.replaceAll(/,\s*([}\]])/gu, "$1")

export const mapWorkspaceExportTarget = (
	target: string,
	rootDir: string,
): string | { readonly types: string; readonly default: string } => {
	if (target.startsWith("./public/")) {
		return target
	}
	const stripPrefix = rootDir === "." ? "./" : `./${rootDir}/`
	if (!target.startsWith(stripPrefix)) {
		throw new Error(`Export target ${target} does not start with ${stripPrefix}`)
	}
	const rel = target.slice(stripPrefix.length)
	if (rel.endsWith(".ts")) {
		const base = rel.slice(0, -3)
		return {
			types: `./dist/${base}.d.ts`,
			default: `./dist/${base}.js`,
		}
	}
	return `./dist/${rel}`
}

const copyNonTypeScriptAssets = async (srcDir: string, destDir: string): Promise<void> => {
	if (!existsSync(srcDir)) {
		return
	}
	const entries = (await readdir(srcDir)).toSorted()
	for (const entry of entries) {
		const from = join(srcDir, entry)
		const to = join(destDir, entry)
		const info = await stat(from)
		if (info.isDirectory()) {
			await copyNonTypeScriptAssets(from, to)
		} else if (!entry.endsWith(".ts") && !entry.endsWith(".tsx") && !entry.endsWith(".mts")) {
			await mkdir(dirname(to), { recursive: true })
			await cp(from, to)
		}
	}
}

const collectRelativeFiles = async (root: string, current = root): Promise<Array<string>> => {
	const files: Array<string> = []
	const entries = (await readdir(current)).toSorted()
	for (const entry of entries) {
		const full = join(current, entry)
		const info = await stat(full)
		if (info.isDirectory()) {
			files.push(...(await collectRelativeFiles(root, full)))
		} else if (info.isFile()) {
			files.push(relative(root, full).replaceAll("\\", "/"))
		}
	}
	return files.toSorted()
}

export const packDeterministicTarGz = async (packageDir: string): Promise<Uint8Array> => {
	const relFiles = await collectRelativeFiles(packageDir)
	const entries: Array<TarEntry> = []
	for (const rel of relFiles) {
		const body = new Uint8Array(await readFile(join(packageDir, rel)))
		entries.push({
			header: {
				name: `package/${rel}`,
				size: body.byteLength,
				type: "file",
				mode: 0o644,
				mtime: new Date(0),
				uid: 0,
				gid: 0,
				uname: "",
				gname: "",
			},
			body,
		})
	}
	const tarBytes = await packTar(entries)
	const gzipped = new Uint8Array(gzipSync(tarBytes, { level: 9 }))
	// Normalize gzip header mtime (bytes 4..7) and OS flag (byte 9 = Unix) for cross-OS determinism.
	gzipped[4] = 0
	gzipped[5] = 0
	gzipped[6] = 0
	gzipped[7] = 0
	gzipped[9] = 3
	return gzipped
}

const resolveDependencySpec = (
	dep: string,
	spec: string,
	packedUrls: ReadonlyMap<string, string>,
	catalog: Readonly<Record<string, string>>,
	namedCatalogs: Readonly<Record<string, Readonly<Record<string, string>>>>,
): string => {
	if (spec.startsWith("workspace:")) {
		const url = packedUrls.get(dep)
		if (url === undefined) {
			throw new Error(`Workspace dependency ${dep} was not packed before its dependent`)
		}
		return url
	}
	if (spec === "catalog:") {
		const resolved = catalog[dep]
		if (resolved === undefined) {
			throw new Error(`Missing root catalog entry for ${dep}`)
		}
		return resolved
	}
	if (spec.startsWith("catalog:")) {
		const catalogName = spec.slice("catalog:".length)
		const resolved = namedCatalogs[catalogName]?.[dep]
		if (resolved === undefined) {
			throw new Error(`Missing named catalog "${catalogName}" entry for ${dep}`)
		}
		return resolved
	}
	return spec
}

export interface PackWorkspaceOptions {
	readonly sourceRoot?: string
	readonly outDir?: string
	readonly baseUrl?: string
	readonly commit?: string
}

export const packWorkspacePackages = async (
	options: PackWorkspaceOptions = {},
): Promise<PackedWorkspaceManifest> => {
	const sourceRoot = resolve(options.sourceRoot ?? workspaceRepoRoot)
	const outDir = resolve(options.outDir ?? defaultWorkspacePackDir)
	const baseUrl = options.baseUrl ?? `file://${outDir}`
	const commit =
		options.commit ??
		execFileSync("git", ["-C", sourceRoot, "rev-parse", "HEAD"], {
			encoding: "utf8",
		}).trim()
	const shortSha = commit.slice(0, 12)

	const rootManifest = Schema.decodeSync(RootManifest)(
		await readFile(join(sourceRoot, "package.json"), "utf8"),
	)
	const catalog = rootManifest.workspaces?.catalog ?? {}
	const namedCatalogs = rootManifest.workspaces?.catalogs ?? {}
	await rm(outDir, { recursive: true, force: true })
	await mkdir(outDir, { recursive: true })
	const stageRoot = await mkdtemp(join(tmpdir(), "checkfu-pack-workspace-"))

	const packedUrls = new Map<string, string>()
	const packages: Record<string, PackedWorkspaceArtifact> = {}

	try {
		for (const spec of WORKSPACE_PACKAGE_SPECS) {
			const pkgSrcDir = join(sourceRoot, spec.dir)
			const compilerBin = join(sourceRoot, "node_modules", ".bin", spec.compiler ?? "tsc")
			if (!existsSync(compilerBin)) {
				throw new Error(`Missing compiler at ${compilerBin}. Run bun install first.`)
			}
			const pkg = Schema.decodeSync(PackageManifest)(
				await readFile(join(pkgSrcDir, "package.json"), "utf8"),
			)
			const safeName = pkg.name.replace(/^@/u, "").replaceAll("/", "-")
			const pkgStageDir = join(stageRoot, safeName, "package")
			const distDir = join(pkgStageDir, "dist")
			await mkdir(distDir, { recursive: true })

			const tsconfigPath = join(pkgSrcDir, "tsconfig.json")
			const pkgTs = Schema.decodeSync(TsconfigSnippet)(
				stripJsonComments(await readFile(tsconfigPath, "utf8")),
			)
			const buildTsconfigPath = join(stageRoot, `tsconfig.${safeName}.json`)
			await writeFile(
				buildTsconfigPath,
				JSON.stringify(
					{
						extends: tsconfigPath,
						compilerOptions: {
							noEmit: false,
							declaration: true,
							// Declaration bytes are part of the package URL.
							stableTypeOrdering: true,
							rewriteRelativeImportExtensions: true,
							rootDir: join(pkgSrcDir, spec.rootDir),
							outDir: distDir,
							incremental: false,
							...(pkgTs.compilerOptions?.types !== undefined
								? {
										typeRoots: [
											join(pkgSrcDir, "node_modules", "@types"),
											join(pkgSrcDir, "node_modules"),
											join(sourceRoot, "node_modules", "@types"),
										],
									}
								: {}),
						},
						include: spec.include.map((inc) => join(pkgSrcDir, inc)),
					},
					null,
					2,
				),
			)

			const [command, ...args] =
				spec.compiler === "tsrs" ? [process.execPath, compilerBin] : [compilerBin]
			execFileSync(command, [...args, "-p", buildTsconfigPath], {
				cwd: sourceRoot,
				stdio: "pipe",
				timeout: 120_000,
			})

			for (const inc of spec.include) {
				const absInc = join(pkgSrcDir, inc)
				if (existsSync(absInc) && (await stat(absInc)).isDirectory()) {
					const destSub = spec.rootDir === "." ? join(distDir, inc) : distDir
					await copyNonTypeScriptAssets(absInc, destSub)
				}
			}

			for (const asset of spec.extraAssets ?? []) {
				const from = join(pkgSrcDir, asset)
				if (existsSync(from)) {
					await cp(from, join(pkgStageDir, asset), { recursive: true })
				}
			}

			const licensePath = join(sourceRoot, "LICENSE")
			if (existsSync(licensePath)) {
				await cp(licensePath, join(pkgStageDir, "LICENSE"))
			}

			const dependencies: Record<string, string> = {}
			for (const [dep, depSpec] of Object.entries(pkg.dependencies ?? {}).toSorted(([a], [b]) =>
				a.localeCompare(b),
			)) {
				dependencies[dep] = resolveDependencySpec(dep, depSpec, packedUrls, catalog, namedCatalogs)
			}

			const rawExports = {
				...(pkg.exports ?? {}),
				...(spec.extraExports ?? {}),
			}
			const exportsMap: Record<
				string,
				string | { readonly types: string; readonly default: string }
			> = {}
			for (const [subpath, target] of Object.entries(rawExports)) {
				exportsMap[subpath] = mapWorkspaceExportTarget(target, spec.rootDir)
			}
			exportsMap["./package.json"] = "./package.json"

			const version = `0.0.0-oss.${shortSha}`
			const packedManifest = {
				name: pkg.name,
				version,
				license: pkg.license ?? "Apache-2.0",
				type: pkg.type ?? "module",
				...(pkg.sideEffects !== undefined ? { sideEffects: pkg.sideEffects } : {}),
				exports: exportsMap,
				dependencies,
				checkfuCommit: commit,
			}
			await writeFile(
				join(pkgStageDir, "package.json"),
				`${JSON.stringify(packedManifest, null, "\t")}\n`,
			)

			const tgz = await packDeterministicTarGz(pkgStageDir)
			const sha256 = createHash("sha256").update(tgz).digest("hex")
			const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`
			const filename = `${safeName}-${sha256}.tgz`
			const file = join(outDir, filename)
			await writeFile(file, tgz)

			const key = `${pkg.name}/-/${sha256}.tgz`
			const url = baseUrl.startsWith("file://")
				? `file://${file}`
				: `${baseUrl.replace(/\/+$/u, "")}/${key}`

			packedUrls.set(pkg.name, url)
			packages[pkg.name] = {
				name: pkg.name,
				version,
				filename,
				key,
				file,
				sha256,
				integrity,
				url,
			}
		}

		const manifest: PackedWorkspaceManifest = { commit, packages }
		await writeFile(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`)
		return manifest
	} finally {
		await rm(stageRoot, { recursive: true, force: true })
	}
}

const parseCliArgs = (argv: ReadonlyArray<string>): PackWorkspaceOptions => {
	let outDir: string | undefined
	let baseUrl: string | undefined
	let commit: string | undefined
	let sourceRoot: string | undefined
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		const next = argv[i + 1]
		if (arg === "--out" && next !== undefined) {
			outDir = next
			i += 1
		} else if (arg === "--base-url" && next !== undefined) {
			baseUrl = next
			i += 1
		} else if (arg === "--commit" && next !== undefined) {
			commit = next
			i += 1
		} else if (arg === "--source" && next !== undefined) {
			sourceRoot = next
			i += 1
		} else if (arg === "--help" || arg === "-h") {
			process.stdout.write(
				"Usage: bun tools/release/PackWorkspace.ts [--out <dir>] [--base-url <url>] [--commit <sha>] [--source <dir>]\n",
			)
			process.exit(0)
		} else {
			throw new Error(`Unknown argument: ${arg}`)
		}
	}
	return {
		...(outDir !== undefined ? { outDir } : {}),
		...(baseUrl !== undefined ? { baseUrl } : {}),
		...(commit !== undefined ? { commit } : {}),
		...(sourceRoot !== undefined ? { sourceRoot } : {}),
	}
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	const manifest = await packWorkspacePackages(parseCliArgs(process.argv.slice(2)))
	process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`)
}
