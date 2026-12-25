import { spawnSync } from "node:child_process"
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { dirname, join, posix, relative, resolve } from "node:path"
import { parseAgentDefinition } from "@checkfu/authoring/document"
import * as HarnessLimits from "@checkfu/pi/session-protocol"
import { catalogByKind } from "@checkfu/integrations/catalog"
import { channels } from "@checkfu/integrations/channels"
import { webhookKeysUrl, webhooks } from "@checkfu/integrations/webhooks"
import { InboundBindingType } from "@checkfu/sdk/InboundSources"
import * as SdkLimits from "@checkfu/sdk/Limits"
import { parse } from "@cloudflare/forge"
import * as Schema from "effect/Schema"
import { generateApplySchemas } from "./ApplySchemas.ts"
import { generateCliFiles } from "./CliTransformer.ts"
import { numberMinimums } from "./JsonShapes.ts"
import { generateDocsTables } from "./DocsTables.ts"
import { generateMcpFiles } from "./McpTransformer.ts"
import { exportDeterministicOpenApiJson } from "./OpenApiExport.ts"
import { shareOpenApiSchemas } from "./OpenApiShare.ts"
import { generateSdkFiles } from "./SdkTransformer.ts"
import { pythonClient } from "./Python.ts"

const THIS_DIR = import.meta.dirname
export const REPO_ROOT = resolve(THIS_DIR, "../../..")

const generatedDirectories = {
	cli: "apps/cli/src/generated",
	sdk: "packages/sdk/src/generated",
	mcp: "apps/mcp/src/generated",
	docs: "apps/docs/snippets/generated",
}

export interface EmittedArtifact {
	readonly relativePath: string
	readonly content: string
}

// Keep the portable Worker and container bounds aligned with the SDK's public limits.
const sharedHarnessLimits = [
	"MAX_MESSAGE_TEXT_LENGTH",
	"MAX_TOOL_CALLS_PER_TURN",
	"MAX_TOOL_INPUT_JSON_LENGTH",
	"MAX_QUERY_INTEGER",
] as const

const inboundSourceNames = (): string => {
	const names = Object.fromEntries(
		InboundBindingType.literals.map((source) => [
			source,
			source === "webhook" ? "Signed webhook" : webhooks[source].name,
		]),
	)
	return `// Generated from the installed Integrations catalog and the Checkfu inbound binding types.\nexport const inboundSourceNames = ${JSON.stringify(names, null, "\t")} as const\n`
}

const tokenChannelServices = (): string => {
	const catalogChannels: Readonly<
		Record<string, { readonly channel: { readonly protocol: string } }>
	> = channels
	const ids = Object.keys(catalogChannels)
		.filter(
			(id) => catalogChannels[id]?.channel.protocol === "catalog" && webhookKeysUrl(id) !== null,
		)
		.sort()
	const entries = ids.map(
		(id) =>
			`\t${JSON.stringify(id)}: async () => (await import(${JSON.stringify(`@checkfu/integrations/services/${id}`)})).default,`,
	)
	return [
		"// Generated from the installed Integrations catalog: the definitions of catalog channels proven by a vendor-signed token, loaded on first use.",
		'import type { ServiceDefinition } from "@checkfu/integrations/validate"',
		"",
		"export const tokenChannelServices = {",
		...entries,
		"} satisfies Readonly<Record<string, () => Promise<ServiceDefinition>>>",
		"",
	].join("\n")
}

const decodeServiceModule = Schema.decodeUnknownSync(
	Schema.Struct({
		default: Schema.Struct({
			reference: Schema.Struct({
				credentials: Schema.Record(
					Schema.String,
					Schema.Struct({ type: Schema.String, client_auth: Schema.optionalKey(Schema.String) }),
				),
				surfaces: Schema.Struct({
					api: Schema.optionalKey(
						Schema.Struct({
							accepts: Schema.optionalKey(
								Schema.Array(
									Schema.Struct({
										credential: Schema.String,
										send: Schema.optionalKey(
											Schema.Struct({
												header: Schema.optionalKey(Schema.String),
												value: Schema.optionalKey(Schema.String),
												headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
											}),
										),
									}),
								),
							),
						}),
					),
				}),
			}),
		}),
	}),
)

const CLIENT_AUTHS = new Set([undefined, "client_secret_basic", "client_secret_post"])

// The catalog APIs that accept a client-credentials credential whose access token travels as a
// plain Bearer header, with the IDs of those credentials.
const loadClientCredentialServices = async () => {
	const found: Array<readonly [id: string, credentials: ReadonlyArray<string>]> = []
	const ids = catalogByKind.connector.map(({ id }) => id).toSorted()
	for (const id of ids) {
		const entry: unknown = await import("@checkfu/integrations/services/" + id)
		const { reference } = decodeServiceModule(entry).default
		const accepted = (reference.surfaces.api?.accepts ?? []).flatMap(({ credential, send }) => {
			const entry = Object.hasOwn(reference.credentials, credential)
				? reference.credentials[credential]
				: undefined
			return entry?.type === "client_credentials" &&
				CLIENT_AUTHS.has(entry.client_auth) &&
				send?.headers === undefined &&
				send?.header?.toLowerCase() === "authorization" &&
				send.value === "Bearer {access_token}"
				? [credential]
				: []
		})
		if (accepted.length > 0) {
			found.push([id, accepted])
		}
	}
	return found
}

const clientCredentialCatalog = await loadClientCredentialServices()

const clientCredentialServices = (): string =>
	[
		"// Generated from the installed Integrations catalog: the catalog APIs that accept a client-credentials credential sent as a Bearer access token, with those credentials' IDs and the definition loaded on first use.",
		'import type { ServiceDefinition } from "@checkfu/integrations/validate"',
		"",
		"export const clientCredentialServices = {",
		...clientCredentialCatalog.map(
			([id, credentials]) =>
				`\t${JSON.stringify(id)}: { credentials: ${JSON.stringify(credentials)}, load: async () => (await import(${JSON.stringify(`@checkfu/integrations/services/${id}`)})).default },`,
		),
		"} satisfies Readonly<Record<string, { readonly credentials: ReadonlyArray<string>; readonly load: () => Promise<ServiceDefinition> }>>",
		"",
	].join("\n")

const decodeSdkManifest = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
)

const sdkVersion = (): string => {
	const { version } = decodeSdkManifest(
		readFileSync(join(REPO_ROOT, "packages/sdk/package.json"), "utf8"),
	)
	return `// Generated from packages/sdk/package.json.\nexport const VERSION = ${JSON.stringify(version)}\n`
}

const agentStarters = () => {
	const definitions = Object.fromEntries(
		["coding", "shell", "research", "plain"].map((id) => {
			const file = join(REPO_ROOT, "examples", id, "agents", "agent.yaml")
			const { model: _model, ...definition } = parseAgentDefinition(readFileSync(file, "utf8"))
			return [id, definition]
		}),
	)
	return `// Generated from examples/*/agents/agent.yaml. The Dashboard picks the model.\nexport const starterDefinitions = ${JSON.stringify(definitions)} as const\n`
}

const buildAllArtifacts = (): ReadonlyArray<EmittedArtifact> => {
	const mismatch = sharedHarnessLimits.find((limit) => HarnessLimits[limit] !== SdkLimits[limit])
	if (mismatch !== undefined) {
		throw new Error(
			`Harness ${mismatch} (${HarnessLimits[mismatch]}) differs from the SDK (${SdkLimits[mismatch]}).`,
		)
	}
	const openApiJson = exportDeterministicOpenApiJson()
	const published = shareOpenApiSchemas(openApiJson)
	const forge = parse(openApiJson)
	const cliFiles = generateCliFiles(forge, numberMinimums(openApiJson))
	const sdkFiles = generateSdkFiles(forge)
	const mcpFiles = generateMcpFiles(forge, openApiJson)

	return [
		{
			relativePath: "openapi.json",
			content: published,
		},
		{
			relativePath: "apps/api/public/openapi.json",
			content: published,
		},
		{
			relativePath: "apps/docs/openapi.json",
			content: published,
		},
		...generateApplySchemas(),
		{ relativePath: "apps/app/src/generated/AgentStarters.ts", content: agentStarters() },
		...pythonClient(openApiJson),
		{
			relativePath: `${generatedDirectories.sdk}/InboundSourceNames.ts`,
			content: inboundSourceNames(),
		},
		{
			relativePath: "apps/api/src/generated/TokenChannelServices.ts",
			content: tokenChannelServices(),
		},
		{
			relativePath: "apps/api/src/generated/ClientCredentialServices.ts",
			content: clientCredentialServices(),
		},
		{
			relativePath: `${generatedDirectories.sdk}/Version.ts`,
			content: sdkVersion(),
		},
		...cliFiles.map((file) => ({
			relativePath: `${generatedDirectories.cli}/${file.path}`,
			content: file.content,
		})),
		...sdkFiles.map((file) => ({
			relativePath: `${generatedDirectories.sdk}/${file.path}`,
			content: file.content,
		})),
		...mcpFiles.map((file) => ({
			relativePath: `${generatedDirectories.mcp}/${file.path}`,
			content: file.content,
		})),
		{
			relativePath: `${generatedDirectories.docs}/catalog-coverage.mdx`,
			content: catalogCoverage(),
		},
		...generateDocsTables(forge, openApiJson).map((file) => ({
			relativePath: `${generatedDirectories.docs}/${file.path}`,
			content: file.content,
		})),
	]
}

const formatArtifacts = (
	artifacts: ReadonlyArray<EmittedArtifact>,
	repoRoot: string,
): ReadonlyArray<EmittedArtifact> => {
	const scratch = mkdtempSync(join(repoRoot, ".forge-gen-"))
	try {
		const scratchPaths: Array<string> = []
		for (const artifact of artifacts) {
			const dest = join(scratch, artifact.relativePath)
			mkdirSync(dirname(dest), { recursive: true })
			writeFileSync(dest, artifact.content, "utf8")
			scratchPaths.push(dest)
		}
		const oxfmtBin = join(repoRoot, "node_modules", ".bin", "oxfmt")
		const result = spawnSync(oxfmtBin, scratchPaths, {
			cwd: repoRoot,
			encoding: "utf8",
		})
		if (result.status !== 0) {
			throw new Error(`oxfmt failed on generated files:\n${result.stderr || result.stdout}`)
		}
		return artifacts.map((artifact) => ({
			relativePath: artifact.relativePath,
			content: readFileSync(join(scratch, artifact.relativePath), "utf8"),
		}))
	} finally {
		rmSync(scratch, { recursive: true, force: true })
	}
}

const checkOutputPaths = (repoRoot: string, artifacts: ReadonlyArray<EmittedArtifact>): void => {
	const directories = new Set([
		...Object.values(generatedDirectories),
		...artifacts.map(({ relativePath }) => posix.dirname(relativePath)),
	])
	for (const directory of directories) {
		let parent = repoRoot
		for (const part of directory.split("/")) {
			parent = join(parent, part)
			const info = lstatSync(parent, { throwIfNoEntry: false })
			if (info === undefined) {
				break
			}
			if (!info.isDirectory()) {
				throw new Error(`Expected a directory within the checkout at ${relative(repoRoot, parent)}`)
			}
		}
	}
	for (const { relativePath } of artifacts) {
		const info = lstatSync(join(repoRoot, relativePath), { throwIfNoEntry: false })
		if (info !== undefined && (!info.isFile() || info.nlink > 1)) {
			throw new Error(`Expected a regular generated file at ${relativePath}`)
		}
	}
}

const staleArtifacts = (repoRoot: string, artifacts: ReadonlyArray<EmittedArtifact>) => {
	const emitted = new Set(artifacts.map((artifact) => join(repoRoot, artifact.relativePath)))
	const stale: Array<string> = []
	const visit = (directory: string): void => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) {
				visit(path)
			} else if (!emitted.has(path)) {
				stale.push(relative(repoRoot, path))
			}
		}
	}
	for (const directory of Object.values(generatedDirectories)) {
		const root = join(repoRoot, directory)
		if (lstatSync(root, { throwIfNoEntry: false }) !== undefined) {
			visit(root)
		}
	}
	return stale.sort()
}

let generated: ReadonlyArray<EmittedArtifact> | undefined

export const generateAllArtifacts = (): ReadonlyArray<EmittedArtifact> =>
	(generated ??= buildAllArtifacts())

const packageCoverageBlock =
	/^<!-- catalog-coverage:start -->\n([\s\S]*?)^<!-- catalog-coverage:end -->$/mu

const catalogCoverage = (): string => {
	const installed = new URL("../README.md", import.meta.resolve("@checkfu/integrations/catalog"))
	const coverage = packageCoverageBlock.exec(readFileSync(installed, "utf8"))?.[1]
	if (coverage === undefined) {
		throw new Error("Expected a catalog coverage block in the Integrations README.")
	}
	return `${coverage.trim()}\n`
}

export interface GenerateResult {
	readonly ok: boolean
	readonly drifted: ReadonlyArray<string>
}

export const runGenerate = (options?: {
	readonly check?: boolean
	readonly repoRoot?: string
}): GenerateResult => {
	const repoRoot = options?.repoRoot ?? REPO_ROOT
	const check = options?.check ?? false
	const artifacts = generateAllArtifacts()
	checkOutputPaths(repoRoot, artifacts)
	const formatted = formatArtifacts(artifacts, repoRoot)
	const stale = staleArtifacts(repoRoot, formatted)

	if (!check) {
		for (const path of stale) {
			rmSync(join(repoRoot, path))
			process.stdout.write(`forge: removed ${path}\n`)
		}
		for (const artifact of formatted) {
			const target = join(repoRoot, artifact.relativePath)
			mkdirSync(dirname(target), { recursive: true })
			writeFileSync(target, artifact.content, "utf8")
			process.stdout.write(`forge: wrote ${artifact.relativePath}\n`)
		}
		return { ok: true, drifted: [] }
	}

	const drifted = stale.slice()
	for (const path of stale) {
		process.stderr.write(`forge drift: ${path} is no longer generated\n`)
	}
	for (const artifact of formatted) {
		const target = join(repoRoot, artifact.relativePath)
		let existing: string | undefined
		try {
			existing = readFileSync(target, "utf8")
		} catch {
			drifted.push(artifact.relativePath)
			process.stderr.write(`forge drift: missing ${relative(repoRoot, target)}\n`)
			continue
		}
		if (existing !== artifact.content) {
			drifted.push(artifact.relativePath)
			process.stderr.write(`forge drift: ${relative(repoRoot, target)} differs from its source\n`)
		}
	}

	if (drifted.length > 0) {
		process.stderr.write("\nRun `bun run generate` and commit the updated generated files.\n")
		return { ok: false, drifted }
	}

	process.stdout.write(`forge: ${formatted.length} generated artifact(s) match their sources\n`)
	return { ok: true, drifted: [] }
}

export const runGenerateCommand = (
	args: ReadonlyArray<string>,
	generate: typeof runGenerate = runGenerate,
): number => {
	const check = args.length === 1 && args[0] === "--check"
	if (args.length !== 0 && !check) {
		process.stderr.write("Usage: bun run generate [--check]\n")
		return 1
	}
	return generate({ check }).ok ? 0 : 1
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename

if (isMain) {
	process.exitCode = runGenerateCommand(process.argv.slice(2))
}
