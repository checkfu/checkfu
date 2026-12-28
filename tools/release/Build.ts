import * as Schema from "effect/Schema"
import { unpackTar } from "modern-tar"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { prepareCandidateDirectory, validateCandidateDestination } from "./CandidateDirectory.ts"
import {
	checkoutReleaseSource,
	installReleaseDependencies,
	isDirtyCheckout,
	releaseGit,
} from "./ReleaseSource.ts"

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
export const releaseRoot = join(repoRoot, "dist", "npm")

export const BUILD_CREDENTIAL_SENTINEL = "ck_packaging_must_never_embed_credentials"
const CANDIDATE_RECORD = "candidates.json"
export const QUALIFIED_RECORD = "qualified.json"

/** The oldest Node.js the published packages run on; npm-packages.yml tests them there. */
export const NODE_FLOOR = "22.0.0"
const CANDIDATE_ENV = "CHECKFU_RELEASE_CANDIDATES"
const CANDIDATE_INTEGRITY_ENV = "CHECKFU_RELEASE_CANDIDATES_INTEGRITY"
const PACKAGE_IDENTITIES = ["checkfu", "@checkfu/sdk"] as const
const PackageIdentity = Schema.Literals(PACKAGE_IDENTITIES)
const Candidate = Schema.Struct({
	name: PackageIdentity,
	version: Schema.String,
	filename: Schema.String,
	size: Schema.Int.check(Schema.isGreaterThan(0)),
	integrity: Schema.String,
})
type Candidate = typeof Candidate.Type
const Candidates = Schema.fromJsonString(
	Schema.Struct({
		commit: Schema.String,
		source: Schema.Literals(["commit", "working-tree"]),
		packages: Schema.Tuple([Candidate, Candidate]),
	}),
)
type Candidates = typeof Candidates.Type
const decodeCandidates = Schema.decodeUnknownSync(Candidates)
const PackedManifest = Schema.fromJsonString(
	Schema.Struct({ name: PackageIdentity, version: Schema.String }),
)
const decodePackedManifest = Schema.decodeUnknownSync(PackedManifest)
const decodePackOutput = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Tuple([Schema.Struct({ filename: Schema.String })])),
)

const SourceManifest = Schema.fromJsonString(
	Schema.Struct({ version: Schema.String, exports: Schema.Record(Schema.String, Schema.String) }),
)
const WorkspaceManifest = Schema.fromJsonString(
	Schema.Struct({
		workspaces: Schema.Struct({ catalog: Schema.Struct({ effect: Schema.String }) }),
	}),
)
const manifest = async (path: string, sourceRoot = repoRoot) =>
	Schema.decodeSync(SourceManifest)(await readFile(join(sourceRoot, path, "package.json"), "utf8"))

const prepare = async (root: string, name: string, source: string, sourceRoot: string) => {
	const directory = join(root, name)
	await rm(directory, { recursive: true, force: true })
	await mkdir(directory, { recursive: true })
	await copyFile(join(sourceRoot, "LICENSE"), join(directory, "LICENSE"))
	await copyFile(join(sourceRoot, source, "README.md"), join(directory, "README.md"))
	return directory
}

const metadata = (name: string, version: string, directory: string) => ({
	name,
	version,
	license: "Apache-2.0",
	type: "module",
	repository: { type: "git", url: "git+https://github.com/checkfu/checkfu.git", directory },
	bugs: { url: "https://github.com/checkfu/checkfu/issues" },
	engines: { node: `>=${NODE_FLOOR}` },
	publishConfig: { access: "public" },
})

const bundleNotices = async (directory: string, metafile: string, sourceRoot: string) => {
	const metadata = Schema.decodeSync(
		Schema.fromJsonString(Schema.Struct({ inputs: Schema.Record(Schema.String, Schema.Unknown) })),
	)(await readFile(metafile, "utf8"))
	const roots = new Set<string>()
	for (const input of Object.keys(metadata.inputs)) {
		const match = resolve(sourceRoot, input)
			.replaceAll("\\", "/")
			.match(/^(.*\/node_modules\/)((?:@[^/]+\/)?[^/]+)/)
		if (match !== null && match[1] !== undefined && match[2] !== undefined) {
			roots.add(match[1] + match[2])
		}
	}
	const notices: Array<string> = []
	for (const root of [...roots].sort()) {
		const dependency = Schema.decodeSync(
			Schema.fromJsonString(Schema.Struct({ name: Schema.String, version: Schema.String })),
		)(await readFile(join(root, "package.json"), "utf8"))
		const candidates = ["LICENSE", "LICENSE.md", "LICENSE.txt", "license", "LICENCE"].map((name) =>
			join(root, name),
		)
		if (dependency.name === "@earendil-works/pi-ai") {
			candidates.push(
				join(sourceRoot, `tools/release/licenses/pi-ai-${dependency.version}.LICENSE`),
			)
		}
		const license = candidates.find(existsSync)
		if (license === undefined) {
			throw new Error(`Missing bundled license for ${dependency.name}@${dependency.version}`)
		}
		notices.push(`${dependency.name}@${dependency.version}\n\n${await readFile(license, "utf8")}`)
	}
	await writeFile(join(directory, "THIRD_PARTY_LICENSES"), notices.join("\n\n---\n\n"))
	await rm(metafile)
}

export const buildCliPackage = async (
	root = releaseRoot,
	sourceRoot = repoRoot,
): Promise<string> => {
	const source = "apps/cli"
	const { version } = await manifest(source, sourceRoot)
	const runnerImageTag = execFileSync(
		"bun",
		["--no-env-file", join(sourceRoot, "apps", "cli", "scripts", "Image.ts")],
		{
			cwd: sourceRoot,
			encoding: "utf8",
			timeout: 60_000,
		},
	).trim()
	const directory = await prepare(root, "checkfu", source, sourceRoot)
	const metafile = join(directory, "inputs.json")
	await mkdir(join(directory, "bin"))
	execFileSync(
		"bun",
		[
			"build",
			"--target=node",
			"--packages=bundle",
			"--define",
			"CHECKFU_STANDALONE=true",
			"--define",
			`CHECKFU_RUNNER_IMAGE_TAG=${JSON.stringify(runnerImageTag)}`,
			"--banner",
			"#!/usr/bin/env node",
			join(sourceRoot, source, "src/Node.ts"),
			"--outfile",
			join(directory, "bin/checkfu.mjs"),
			`--metafile=${metafile}`,
		],
		{ cwd: sourceRoot, stdio: "pipe", timeout: 60_000 },
	)
	await bundleNotices(directory, metafile, sourceRoot)
	await chmod(join(directory, "bin/checkfu.mjs"), 0o755)
	await writeFile(
		join(directory, "package.json"),
		JSON.stringify(
			{
				...metadata("checkfu", version, source),
				description:
					"Run Checkfu agents from your terminal and author projects as YAML or Markdown",
				bin: { checkfu: "bin/checkfu.mjs" },
				files: ["bin", "README.md", "LICENSE", "THIRD_PARTY_LICENSES"],
			},
			null,
			2,
		) + "\n",
	)
	return directory
}

export const buildSdkPackage = async (
	root = releaseRoot,
	sourceRoot = repoRoot,
	sourceKind: Candidates["source"] = isDirtyCheckout(sourceRoot) ? "working-tree" : "commit",
): Promise<string> => {
	const source = "packages/sdk"
	const { version, exports: sourceExports } = await manifest(source, sourceRoot)
	const workspace = Schema.decodeSync(WorkspaceManifest)(
		await readFile(join(sourceRoot, "package.json"), "utf8"),
	)
	const commit = releaseGit(sourceRoot, "rev-parse", "HEAD").trim()
	const openapi = await readFile(join(sourceRoot, "openapi.json"))
	const served = await readFile(join(sourceRoot, "apps/api/public/openapi.json"))
	if (!openapi.equals(served)) {
		throw new Error("The SDK OpenAPI schema differs from the API schema. Run bun run generate.")
	}
	const directory = await prepare(root, "sdk", source, sourceRoot)
	execFileSync(
		"bun",
		[
			"x",
			"effect-tsgo",
			"tsc",
			"-p",
			join(sourceRoot, source, "tsconfig.build.json"),
			"--outDir",
			join(directory, "dist"),
		],
		{ cwd: sourceRoot, stdio: "pipe", timeout: 120_000 },
	)
	const exports = Object.fromEntries(
		Object.entries(sourceExports)
			.filter(([key]) => !key.includes("*"))
			.map(([key, value]) => [
				key,
				{
					types: value.replace("./src/", "./dist/").replace(/\.ts$/, ".d.ts"),
					default: value.replace("./src/", "./dist/").replace(/\.ts$/, ".js"),
				},
			]),
	)
	await writeFile(
		join(directory, "package.json"),
		JSON.stringify(
			{
				...metadata("@checkfu/sdk", version, source),
				description: "Checkfu API client for JavaScript, TypeScript and Effect",
				sideEffects: false,
				main: "./dist/index.js",
				types: "./dist/index.d.ts",
				exports: {
					...exports,
					"./openapi.json": "./openapi.json",
					"./provenance.json": "./provenance.json",
				},
				files: ["dist", "README.md", "LICENSE", "openapi.json", "provenance.json"],
				peerDependencies: { effect: `~${workspace.workspaces.catalog.effect}` },
				peerDependenciesMeta: { effect: { optional: true } },
			},
			null,
			2,
		) + "\n",
	)
	await writeFile(join(directory, "openapi.json"), openapi)
	await writeFile(
		join(directory, "provenance.json"),
		JSON.stringify(
			{
				version,
				commit,
				source: sourceKind,
				openapi: { sha256: createHash("sha256").update(openapi).digest("hex") },
			},
			null,
			2,
		) + "\n",
	)
	return directory
}

const currentCommit = () => releaseGit(repoRoot, "rev-parse", "HEAD").trim()

const pack = (sourceDirectory: string, destination: string): string => {
	const [packed] = decodePackOutput(
		execFileSync(
			"npm",
			[
				"pack",
				sourceDirectory,
				"--ignore-scripts",
				"--workspaces=false",
				"--pack-destination",
				destination,
				"--json",
			],
			{ cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
		),
	)
	return join(destination, packed.filename)
}

export const integrityOf = (contents: Uint8Array | string): string =>
	`sha512-${createHash("sha512").update(contents).digest("base64")}`

const packedPackage = async (file: string, expected?: Candidate) => {
	const bytes = await readFile(file)
	const filename = basename(file)
	const size = bytes.length
	const integrity = integrityOf(bytes)
	if (expected !== undefined && (size !== expected.size || integrity !== expected.integrity)) {
		throw new Error(`Integrity mismatch for ${filename}`)
	}
	const entries = await unpackTar(gunzipSync(bytes))
	const manifests = entries.filter(({ header }) => header.name === "package/package.json")
	const contents = manifests[0]?.data
	if (manifests.length !== 1 || contents === undefined) {
		throw new Error(`Expected one package manifest in ${file}`)
	}
	return {
		bytes,
		metadata: {
			...decodePackedManifest(new TextDecoder().decode(contents)),
			filename,
			size,
			integrity,
		},
	}
}

const checkPackage = async (directory: string, expected: Candidate, name: Candidate["name"]) => {
	const filename = `${name.replace(/^@/u, "").replace("/", "-")}-${expected.version}.tgz`
	if (expected.name !== name || expected.filename !== filename || basename(filename) !== filename) {
		throw new Error(`Expected an unambiguous ${name} tarball`)
	}
	const found = await packedPackage(join(directory, filename), expected)
	const { metadata } = found
	const source = name === "checkfu" ? "apps/cli" : "packages/sdk"
	const { version } = await manifest(source)
	if (
		metadata.name !== name ||
		metadata.version !== expected.version ||
		metadata.version !== version
	) {
		throw new Error(`Package identity mismatch for ${filename}`)
	}
	return found
}

export const qualifiedPackages = async (
	recordPath: string,
	recordIntegrity?: string,
	source?: Candidates["source"],
) => {
	const encoded = await readFile(recordPath)
	if (recordIntegrity !== undefined && integrityOf(encoded) !== recordIntegrity) {
		throw new Error("The candidate record changed during qualification.")
	}
	const record = decodeCandidates(encoded.toString("utf8"))
	if (source !== undefined && record.source !== source) {
		throw new Error("Release qualification requires packages built from committed source.")
	}
	if (record.commit !== currentCommit()) {
		throw new Error("The candidate source commit differs from this checkout.")
	}
	const directory = dirname(recordPath)
	const cli = await checkPackage(directory, record.packages[0], "checkfu")
	const sdk = await checkPackage(directory, record.packages[1], "@checkfu/sdk")
	return [cli, sdk] as const
}

const packBuiltPackages = async (
	directories: readonly [string, string],
	destination: string,
	provenance: Pick<Candidates, "commit" | "source">,
) => {
	const [cli, sdk] = await Promise.all([
		packedPackage(pack(directories[0], destination)),
		packedPackage(pack(directories[1], destination)),
	])
	const record: Candidates = { ...provenance, packages: [cli.metadata, sdk.metadata] }
	const recordPath = join(destination, CANDIDATE_RECORD)
	const encoded = JSON.stringify(record, null, 2) + "\n"
	await writeFile(recordPath, encoded, { flag: "wx" })
	return { recordPath, integrity: integrityOf(encoded) }
}

const buildCandidates = async (directory: string, commit: string, source: Candidates["source"]) => {
	const scratch = await mkdtemp(join(tmpdir(), "checkfu-release-build-"))
	const previous = process.env["CHECKFU_API_KEY"]
	try {
		process.env["CHECKFU_API_KEY"] = BUILD_CREDENTIAL_SENTINEL
		let sourceRoot = repoRoot
		if (source === "commit") {
			sourceRoot = await checkoutReleaseSource(repoRoot, commit, scratch)
			await installReleaseDependencies(sourceRoot)
		}
		const cli = await buildCliPackage(scratch, sourceRoot)
		const sdk = await buildSdkPackage(scratch, sourceRoot, source)
		return await packBuiltPackages([cli, sdk], directory, { commit, source })
	} finally {
		if (previous === undefined) {
			delete process.env["CHECKFU_API_KEY"]
		} else {
			process.env["CHECKFU_API_KEY"] = previous
		}
		await rm(scratch, { recursive: true, force: true })
	}
}

const requireCleanCheckout = () => {
	if (isDirtyCheckout(repoRoot)) {
		throw new Error("Qualify packages from a clean source commit.")
	}
	return currentCommit()
}

const prepareCandidate = async (directory: string, qualify = false) => {
	const commit = requireCleanCheckout()
	const [cli, sdk] = await Promise.all([manifest("apps/cli"), manifest("packages/sdk")])
	return prepareCandidateDirectory(
		{
			root: repoRoot,
			destination: directory,
			artifacts: [`checkfu-${cli.version}.tgz`, `checkfu-sdk-${sdk.version}.tgz`],
			record: CANDIDATE_RECORD,
			...(qualify ? { qualificationRecord: QUALIFIED_RECORD } : {}),
		},
		(staging) => buildCandidates(staging, commit, "commit"),
		() => {
			if (requireCleanCheckout() !== commit) {
				throw new Error("The checkout changed during package preparation.")
			}
		},
	)
}

const qualifyPrepared = async (destination: string, integrity: string) => {
	const commit = requireCleanCheckout()
	const directory = validateCandidateDestination(repoRoot, destination, [QUALIFIED_RECORD])
	const recordPath = join(directory, CANDIDATE_RECORD)
	await qualifiedPackages(recordPath, integrity, "commit")
	// The installed SDK compiler and deployment build compete for the same runner cores.
	for (const suite of ["test", "test:package"]) {
		execFileSync("bun", ["run", "--cwd", "tools/release", suite, "--no-file-parallelism"], {
			cwd: repoRoot,
			env: { ...process.env, [CANDIDATE_ENV]: recordPath, [CANDIDATE_INTEGRITY_ENV]: integrity },
			stdio: "inherit",
			timeout: 6 * 60_000,
		})
	}
	const packages = await qualifiedPackages(recordPath, integrity, "commit")
	if (requireCleanCheckout() !== commit) {
		throw new Error("The checkout changed during package qualification.")
	}
	const [cli, sdk] = packages
	const record: Candidates = { commit, source: "commit", packages: [cli.metadata, sdk.metadata] }
	await writeFile(join(directory, QUALIFIED_RECORD), JSON.stringify(record, null, 2) + "\n", {
		flag: "wx",
	})
	return packages
}

const printPackages = (
	directory: string,
	packages: Awaited<ReturnType<typeof qualifiedPackages>>,
) => {
	for (const { metadata } of packages) {
		process.stdout.write(`${join(directory, metadata.filename)} ${metadata.integrity}\n`)
	}
}

export const candidateRecordInput = () => {
	const recordPath = process.env[CANDIDATE_ENV]
	const integrity = process.env[CANDIDATE_INTEGRITY_ENV]
	if (recordPath === undefined && integrity === undefined) {
		return undefined
	}
	if (recordPath === undefined || integrity === undefined) {
		throw new Error("Provide the candidate record path and its integrity together.")
	}
	return { recordPath, integrity }
}

export const stageVerificationPackages = async (directory: string) => {
	await mkdir(directory)
	const input =
		candidateRecordInput() ?? (await buildCandidates(directory, currentCommit(), "working-tree"))
	const candidate = { recordPath: resolve(input.recordPath), integrity: input.integrity }
	const packages = await qualifiedPackages(candidate.recordPath, candidate.integrity)
	const accepted = join(directory, "verified")
	await mkdir(accepted)
	const stage = async ({ bytes, metadata }: (typeof packages)[number]) => {
		const destination = join(accepted, metadata.filename)
		await writeFile(destination, bytes, { flag: "wx" })
		return destination
	}
	const paths = await Promise.all([stage(packages[0]), stage(packages[1])])
	return { candidate, packages, paths }
}

export const verifyQualifiedPackages = (directory: string, integrity?: string) =>
	qualifiedPackages(join(directory, QUALIFIED_RECORD), integrity, "commit")

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
	const [command, destination, integrity, ...extra] = process.argv.slice(2)
	if (extra.length > 0) {
		throw new Error("Unexpected package build arguments.")
	}
	if (command === "--prepare" && destination !== undefined && integrity === undefined) {
		const candidate = await prepareCandidate(resolve(destination))
		process.stdout.write(`Candidate record integrity: ${candidate.integrity}\n`)
	} else if (
		command === "--qualify-prepared" &&
		destination !== undefined &&
		integrity !== undefined
	) {
		const directory = resolve(destination)
		printPackages(directory, await qualifyPrepared(directory, integrity))
	} else if (command === "--qualify" && destination !== undefined && integrity === undefined) {
		const directory = resolve(destination)
		const candidate = await prepareCandidate(directory, true)
		await qualifyPrepared(directory, candidate.integrity)
		process.stdout.write(`Qualified packages recorded in ${join(directory, QUALIFIED_RECORD)}\n`)
	} else if (command === "--verify" && destination !== undefined) {
		const directory = resolve(destination)
		printPackages(directory, await verifyQualifiedPackages(directory, integrity))
	} else if ((command === undefined || command === "--cli-only") && destination === undefined) {
		await buildCliPackage()
		if (command !== "--cli-only") {
			await buildSdkPackage()
		}
		process.stdout.write(`Release packages prepared in ${releaseRoot}\n`)
	} else {
		throw new Error(
			"Use --prepare <directory>, --qualify-prepared <directory> <integrity>, --qualify <directory>, --verify <directory> [integrity], or --cli-only.",
		)
	}
}
