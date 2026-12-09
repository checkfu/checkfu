import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { catalog } from "@checkfu/integrations/catalog"
import { activationChallengeHeaders } from "@checkfu/integrations/subscriptions"
import { expect, it } from "vitest"
import {
	checkIntegrationBoundary,
	integrationLiteralViolations,
} from "../src/CheckIntegrationBoundary.ts"

it(
	"keeps catalog endpoints and signature headers out of application and package source",
	{ timeout: 60_000 },
	async () => {
		expect(await checkIntegrationBoundary()).toEqual([])
	},
)

it("catches exact authorities, URL templates and header names while leaving ordinary HTTP and prose alone", () => {
	const source = [
		'const live = "https://api.cloudflare.com/client/v4";',
		'const authority = "api.cloudflare.com";',
		"const request = `https://api.cloudflare.com/client/v4/${id}`;",
		'const signature = "Webhook-Signature";',
		'const allowed = ["Content-Type", "Authorization", "See the api.cloudflare.com docs", "https://api.cloudflare.com.evil.example/path"];',
	].join("\n")
	expect(
		integrationLiteralViolations(
			"apps/api/src/Example.ts",
			source,
			new Set(["api.cloudflare.com"]),
		),
	).toHaveLength(4)
})

it("reads API header ownership from the installed catalog", async () => {
	const root = mkdtempSync(join(tmpdir(), "checkfu-integrations-boundary-"))
	try {
		execFileSync("git", ["init", "-q"], { cwd: root })
		const file = "apps/api/src/Example.ts"
		mkdirSync(join(root, "apps/api/src"), { recursive: true })
		writeFileSync(
			join(root, file),
			[
				'headers.set("sQuArE-vErSiOn", version)',
				'headers.set("Content-Type", "application/json")',
				'headers.set("User-Agent", label)',
				'const revision = document["revision"]',
			].join("\n"),
		)
		expect(await checkIntegrationBoundary(root)).toEqual([
			`${file}:1: import the integration fact from @checkfu/integrations (sQuArE-vErSiOn)`,
		])
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("allows only the existing first-party endpoint occurrences", () => {
	const source = [
		'const first = "https://openrouter.ai/api/alpha/decisions";',
		'const repeated = "https://openrouter.ai/api/alpha/decisions";',
		'const connector = "https://openrouter.ai/api/v1/models";',
	].join("\n")
	expect(
		integrationLiteralViolations(
			"apps/api/src/Judgment/StoredJudgmentRequest.ts",
			source,
			new Set(["openrouter.ai"]),
		),
	).toHaveLength(2)
})

it("keeps declared activation challenge headers out of application source", () => {
	const header = catalog.flatMap(({ id }) => activationChallengeHeaders(id)).at(0)
	expect(header).toBeDefined()
	const source = `const challengeHeader = ${JSON.stringify(header)}`
	expect(integrationLiteralViolations("apps/api/src/Example.ts", source, new Set())).toHaveLength(1)
})

it("keeps GET activation challenge headers out of application source", () => {
	const header = catalog.flatMap(({ id }) => activationChallengeHeaders(id, "GET")).at(0)
	expect(header).toBeDefined()
	const source = `const challengeHeader = ${JSON.stringify(header)}`
	expect(integrationLiteralViolations("apps/api/src/Example.ts", source, new Set())).toHaveLength(1)
})

it("keeps catalog channel IDs out of generic channel admission", () => {
	const source = 'const provider = "slack"; const note = "Slack can send direct messages.";'
	expect(
		integrationLiteralViolations("apps/api/src/Incoming/InboundChannels.ts", source, new Set()),
	).toHaveLength(1)
	expect(integrationLiteralViolations("packages/sdk/src/Api.ts", source, new Set())).toHaveLength(1)
})

it("allows the shared signature proof tag and still catches the literal header", () => {
	const source = [
		'const proof = encrypted ? selectedProof : "signature";',
		'if (proof === "signature" && event.proof !== "signature") throw error;',
		'const signatureHeader = "signature";',
		'const signed = headers.get("Signature");',
	].join("\n")
	expect(integrationLiteralViolations("apps/api/src/Example.ts", source, new Set())).toEqual([
		"apps/api/src/Example.ts:3: import the integration fact from @checkfu/integrations (signature)",
		"apps/api/src/Example.ts:4: import the integration fact from @checkfu/integrations (Signature)",
	])
})

it("keeps legacy webhook wire tags when a catalog source also supports channels", () => {
	const source = [
		'const InboundBindingInput = Schema.Union([Schema.Struct({ type: Schema.Literal("slack") })])',
		'const selectedChannel = "slack"',
	].join("\n")
	expect(integrationLiteralViolations("packages/sdk/src/Api.ts", source, new Set())).toHaveLength(1)
	expect(
		integrationLiteralViolations(
			"apps/api/src/Incoming/InboundObjects.ts",
			'const type = "slack"; const signatureHeader = "Webhook-Signature"',
			new Set(),
		),
	).toHaveLength(1)
})
