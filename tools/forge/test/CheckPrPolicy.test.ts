import { describe, expect, it } from "vitest"
import {
	DEFAULT_PR_SIZE_BUDGET_LINES,
	SIZE_BUDGET_OVERRIDE_LABEL,
	evaluatePrPolicy,
	isGeneratedPath,
	isKernelPath,
	parseGeneratedPatterns,
	parseGitNumstat,
} from "../src/CheckPrPolicy.ts"

const SAMPLE_GITATTRIBUTES = `
.githooks/pre-commit text eol=lf
packages/sdk/src/generated/** linguist-generated=true
apps/cli/src/generated/** linguist-generated=true
apps/mcp/src/generated/** linguist-generated=true
openapi.json linguist-generated=true
apps/api/public/openapi.json linguist-generated=true
apps/docs/openapi.json linguist-generated=true
apps/api/public/schemas/apply/** linguist-generated=true
`

describe("CheckPrPolicy", () => {
	const generatedPatterns = parseGeneratedPatterns(SAMPLE_GITATTRIBUTES)

	it("identifies generated files from .gitattributes and kernel paths accurately", () => {
		expect(isGeneratedPath("openapi.json", generatedPatterns)).toBe(true)
		expect(isGeneratedPath("apps/docs/openapi.json", generatedPatterns)).toBe(true)
		expect(isGeneratedPath("apps/cli/src/generated/Commands.ts", generatedPatterns)).toBe(true)
		expect(isGeneratedPath("apps/cli/src/Commands/Deploy.ts", generatedPatterns)).toBe(false)

		expect(isKernelPath("apps/api/src/Session/SessionRunner.ts")).toBe(true)
		expect(isKernelPath("apps/api/src/Tenant/TenantStore.ts")).toBe(true)
		expect(isKernelPath("apps/api/src/Repo/RepoStore.ts")).toBe(true)
		expect(isKernelPath("apps/api/src/Pi/PiSession.do.ts")).toBe(true)
		expect(isKernelPath("apps/api/src/Sqlite/Outbox.ts")).toBe(true)
		expect(isKernelPath("packages/pi/src/Pi/Compaction.ts")).toBe(true)
		expect(isKernelPath("packages/sdk/src/Api.ts")).toBe(true)
		expect(isKernelPath("packages/sdk/src/Client.ts")).toBe(false)
		expect(isKernelPath("apps/api/src/Http/Router.ts")).toBe(false)
	})

	it("fails when kernel paths are mixed with hand-written apps/app, apps/cli, or apps/docs edits", () => {
		const violations = evaluatePrPolicy({
			files: [
				{ path: "apps/api/src/Session/SessionRunner.ts", added: 20, deleted: 5 },
				{ path: "apps/cli/src/Commands/Deploy.ts", added: 10, deleted: 2 },
			],
			generatedPatterns,
			labels: [],
		})
		expect(violations).toHaveLength(1)
		expect(violations[0]?.rule).toBe("kernel-separation")
	})

	it("allows kernel changes alongside generated outputs under apps/cli or apps/docs", () => {
		const violations = evaluatePrPolicy({
			files: [
				{ path: "packages/sdk/src/Api.ts", added: 15, deleted: 3 },
				{ path: "openapi.json", added: 4000, deleted: 3000 },
				{ path: "apps/docs/openapi.json", added: 4000, deleted: 3000 },
				{ path: "apps/cli/src/generated/Commands.ts", added: 500, deleted: 400 },
			],
			generatedPatterns,
			labels: [],
		})
		expect(violations).toEqual([])
	})

	it("enforces the hand-written PR size budget while excluding generated files and honoring the override label", () => {
		const oversized = evaluatePrPolicy({
			files: [
				{
					path: "apps/api/src/Http/Router.ts",
					added: DEFAULT_PR_SIZE_BUDGET_LINES + 1,
					deleted: 0,
				},
				{ path: "openapi.json", added: 50_000, deleted: 50_000 },
			],
			generatedPatterns,
			labels: [],
		})
		expect(oversized).toHaveLength(1)
		expect(oversized[0]?.rule).toBe("size-budget")

		const overridden = evaluatePrPolicy({
			files: [
				{
					path: "apps/api/src/Http/Router.ts",
					added: DEFAULT_PR_SIZE_BUDGET_LINES + 500,
					deleted: 0,
				},
			],
			generatedPatterns,
			labels: [SIZE_BUDGET_OVERRIDE_LABEL],
		})
		expect(overridden).toEqual([])
	})

	it("parses git diff --numstat including binary files and renames", () => {
		const parsed = parseGitNumstat(
			[
				"12\t4\tapps/api/src/Sqlite/Outbox.ts",
				"-\t-\tapps/docs/logo.png",
				"3\t1\tapps/api/src/{Old => New}/File.ts",
			].join("\n"),
		)
		expect(parsed).toEqual([
			{ path: "apps/api/src/Sqlite/Outbox.ts", added: 12, deleted: 4 },
			{ path: "apps/docs/logo.png", added: 0, deleted: 0 },
			{ path: "apps/api/src/New/File.ts", added: 3, deleted: 1 },
		])
	})
})
