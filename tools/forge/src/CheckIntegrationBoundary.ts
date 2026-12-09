import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { catalog, catalogByKind } from "@checkfu/integrations/catalog"
import { channels } from "@checkfu/integrations/channels"
import { connectors } from "@checkfu/integrations/connectors"
import type { ConnectorDefinition } from "@checkfu/integrations/connectors"
import { providers } from "@checkfu/integrations/providers"
import type { ProviderDefinition } from "@checkfu/integrations/providers"
import { activationChallengeHeaders } from "@checkfu/integrations/subscriptions"
import * as Schema from "effect/Schema"
import { allWebhookHeaders, webhookHeaders } from "@checkfu/integrations/webhooks"
import { parseSync, Visitor } from "oxc-parser"
import type { Node } from "oxc-parser"
import { listSourceFilesUnder, REPO_ROOT } from "./CheckDirectives.ts"

const sourceTree = /^(?:apps|packages)\/[^/]+\/src\//u
const standaloneHost = /^[\da-z-]+(?:\.[\da-z-]+)+$/iu
const sdkApi = "packages/sdk/src/Api.ts"
const catalogChannelHosts =
	/^(?:apps\/api\/src\/(?:Incoming\/(?:CatalogChannels|InboundChannel[^/]*)|Connection\/VaultChannelFile|Http\/InboundHandlers)|packages\/sdk\/src\/Api)\.ts$/u
const catalogChannelIds = new Set(
	Object.entries(channels).flatMap(([id, entry]) =>
		entry.channel.protocol === "catalog" ? [id] : [],
	),
)

const endpointHost = (value: string): string | undefined => {
	const authority = /^https?:\/\/([^/?#]+)/iu.exec(value)?.[1]
	return authority === undefined || authority.includes("{") ? undefined : URL.parse(value)?.hostname
}

const serviceExecutionFacts = Schema.decodeUnknownSync(
	Schema.Struct({
		default: Schema.Struct({
			reference: Schema.Struct({
				surfaces: Schema.Struct({
					api: Schema.optionalKey(
						Schema.Struct({
							base_url: Schema.optionalKey(Schema.String),
							document_base_url: Schema.optionalKey(Schema.String),
							headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
						}),
					),
					mcp: Schema.optionalKey(Schema.Struct({ url: Schema.String })),
				}),
			}),
		}),
	}),
)

const sharedHttpHeaders = new Set(["content-type", "user-agent", "x-requested-with"])

async function executionFacts() {
	const catalog = await Promise.all(
		catalogByKind.connector.map(async ({ id }) => {
			const entry: unknown = await import("@checkfu/integrations/services/" + id)
			return serviceExecutionFacts(entry).default.reference.surfaces
		}),
	)
	const urls = [
		...Object.values<ProviderDefinition>(providers).flatMap(({ routes }) =>
			Object.values(routes).map((route) => route.base_url),
		),
		...Object.values<ConnectorDefinition>(connectors).map(({ mcp }) => mcp.url),
		...catalog.flatMap(({ api, mcp }) => [api?.base_url, api?.document_base_url, mcp?.url]),
	]
	const hosts = new Set<string>()
	for (const url of urls) {
		const host = url === undefined ? undefined : endpointHost(url)
		if (host !== undefined) {
			hosts.add(host)
		}
	}
	const apiHeaders = new Set(
		catalog.flatMap(({ api }) =>
			Object.keys(api?.headers ?? {})
				.map((name) => name.toLowerCase())
				.filter((name) => name.includes("-") && !sharedHttpHeaders.has(name)),
		),
	)
	return { hosts, apiHeaders }
}

const webhookNames = new Set(
	[
		...allWebhookHeaders,
		...catalog.flatMap(({ id }) => [
			...activationChallengeHeaders(id),
			...activationChallengeHeaders(id, "GET"),
		]),
	].map((header) => header.toLowerCase()),
)
// Authorization is an HTTP credential header, including outside inbound webhook handling.
webhookNames.delete("authorization")
const standardHeaders = webhookHeaders("webhook")

// Judgment transport and Checkfu distribution or environment setup own these endpoints.
const firstPartyUrls = new Map<string, ReadonlyArray<string>>([
	[
		"apps/api/src/Judgment/CloudflareDecision.ts",
		["https://api.cloudflare.com/client/v4/accounts/"],
	],
	["apps/api/src/Judgment/StoredJudgmentRequest.ts", ["https://openrouter.ai/api/alpha/decisions"]],
	[
		"apps/cli/src/Deployment/Distribution.ts",
		[
			"https://api.github.com/repos/checkfu/checkfu/releases/",
			"https://api.github.com/repos/checkfu/checkfu/git/ref/heads/main?request=",
			"https://registry.npmjs.org/@oven/",
		],
	],
	["packages/authoring/src/EnvironmentSetup.ts", ["registry.npmjs.org"]],
])
const firstPartyProtocolFiles = new Set([
	"apps/api/src/Webhooks/WebhookSigning.ts",
	"packages/sdk/src/WebhookVerification.ts",
])
const cliCommands = "apps/cli/src/generated/Commands.ts"

export function integrationLiteralViolations(
	file: string,
	source: string,
	hosts: ReadonlySet<string>,
	apiHeaders: ReadonlySet<string> = new Set(),
): ReadonlyArray<string> {
	const parsed = parseSync(file, source)
	const violations: Array<string> = []
	const allowed = new Set(firstPartyUrls.get(file))
	if (firstPartyProtocolFiles.has(file)) {
		for (const name of standardHeaders) {
			allowed.add(name)
		}
	}
	const cliFlags = new Set<number>()
	// The parsed proof tag can share a word with a raw catalog header.
	const proofTags = new Set<number>()
	// These wire tags select retained webhook schemas, even when their IDs also name channels.
	const webhookTags = new Set<number>()
	let webhookSchema: Node | null = null
	const markSignatureProof = (reference: Node, literal: Node) => {
		const property =
			reference.type === "MemberExpression" && !reference.computed ? reference.property : reference
		if (
			property.type === "Identifier" &&
			property.name === "proof" &&
			literal.type === "Literal" &&
			literal.value === "signature"
		) {
			proofTags.add(literal.start)
		}
	}
	const record = (value: string, start: number) => {
		const host = endpointHost(value) ?? (standaloneHost.test(value) ? value.toLowerCase() : "")
		const normalized = value.toLowerCase()
		const forbidden =
			hosts.has(host) ||
			apiHeaders.has(normalized) ||
			(webhookNames.has(normalized) && !proofTags.has(start)) ||
			(catalogChannelHosts.test(file) &&
				catalogChannelIds.has(normalized) &&
				!webhookTags.has(start))
		if (forbidden && !cliFlags.has(start) && !allowed.delete(value)) {
			const line = source.slice(0, start).split("\n").length
			violations.push(
				`${file}:${line}: import the integration fact from @checkfu/integrations (${host || value})`,
			)
		}
	}
	new Visitor({
		BinaryExpression(node) {
			if (node.operator === "===" || node.operator === "!==") {
				markSignatureProof(node.left, node.right)
				markSignatureProof(node.right, node.left)
			}
		},
		VariableDeclarator(node) {
			if (
				file === sdkApi &&
				node.id.type === "Identifier" &&
				node.id.name === "InboundBindingInput"
			) {
				webhookSchema = node.init ?? null
			}
			if (node.init?.type === "ConditionalExpression") {
				markSignatureProof(node.id, node.init.alternate)
			}
		},
		Property(node) {
			if (
				webhookSchema !== null &&
				node.start >= webhookSchema.start &&
				node.end <= webhookSchema.end &&
				node.key.type === "Identifier" &&
				node.key.name === "type" &&
				node.value.type === "CallExpression"
			) {
				const {
					callee,
					arguments: [tag],
				} = node.value
				if (
					callee.type === "MemberExpression" &&
					!callee.computed &&
					callee.object.type === "Identifier" &&
					callee.object.name === "Schema" &&
					callee.property.type === "Identifier" &&
					callee.property.name === "Literal" &&
					tag?.type === "Literal" &&
					typeof tag.value === "string"
				) {
					webhookTags.add(tag.start)
				}
			}
			if (
				file === cliCommands &&
				node.key.type === "Identifier" &&
				node.key.name === "flagName" &&
				node.value.type === "Literal" &&
				node.value.value === "webhook-id"
			) {
				cliFlags.add(node.value.start)
			}
		},
		CallExpression(node) {
			const flag = node.arguments[0]
			if (
				file === cliCommands &&
				node.callee.type === "Identifier" &&
				node.callee.name === "FlagString" &&
				flag?.type === "Literal" &&
				flag.value === "webhook-id"
			) {
				cliFlags.add(flag.start)
			}
		},
		Literal(node) {
			if (typeof node.value === "string") {
				record(node.value, node.start)
			}
		},
		TemplateLiteral(node) {
			const text = node.quasis[0]?.value.cooked
			// A static URL head has a known authority only when the path starts before interpolation.
			if (
				text !== null &&
				text !== undefined &&
				(node.expressions.length === 0 || /^https?:\/\/[^/?#]+[/?#]/iu.test(text))
			) {
				record(text, node.start)
			}
		},
	}).visit(parsed.program)
	return violations
}

export async function checkIntegrationBoundary(
	repoRoot = REPO_ROOT,
): Promise<ReadonlyArray<string>> {
	const { hosts, apiHeaders } = await executionFacts()
	return listSourceFilesUnder(repoRoot)
		.filter((file) => sourceTree.test(file) && existsSync(resolve(repoRoot, file)))
		.flatMap((file) =>
			integrationLiteralViolations(
				file,
				readFileSync(resolve(repoRoot, file), "utf8"),
				hosts,
				apiHeaders,
			),
		)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	const violations = await checkIntegrationBoundary()
	if (violations.length > 0) {
		process.stderr.write(violations.join("\n") + "\n")
		process.exitCode = 1
	}
}
