import { describe, expect, it } from "vitest"
import {
	checkLimitationFixes,
	evaluatePrPolicy,
	isGeneratedPath,
	isKernelPath,
	loadGeneratedPatterns,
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
		})
		expect(violations).toEqual([])
	})

	it("allows a contract change with the regenerated docs tables but not with a hand-written docs page", () => {
		const files = [
			{ path: "packages/sdk/src/Api.ts", added: 8, deleted: 0 },
			{ path: "apps/docs/snippets/generated/cli-resource-commands.mdx", added: 33, deleted: 32 },
			{ path: "apps/docs/snippets/generated/sdk-resources.mdx", added: 23, deleted: 22 },
		]
		const repositoryPatterns = loadGeneratedPatterns()
		expect(evaluatePrPolicy({ files, generatedPatterns: repositoryPatterns })).toEqual([])
		expect(
			evaluatePrPolicy({
				files: [...files, { path: "apps/docs/reference/cli.mdx", added: 1, deleted: 1 }],
				generatedPatterns: repositoryPatterns,
			}).map(({ rule }) => rule),
		).toEqual(["kernel-separation"])
		expect(evaluatePrPolicy({ files, generatedPatterns }).map(({ rule }) => rule)).toEqual([
			"kernel-separation",
		])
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

it("requires an updated row for each limitation the pull request fixes", () => {
	const diff = "-| LIM-1 | Open |\n+| LIM-1 | Fixed |\n-| LIM-2 | Open |"
	expect(checkLimitationFixes("Fixes LIM-1. Related to LIM-2.", diff)).toEqual([])
	expect(checkLimitationFixes("Closes LIM-1. Resolves LIM-2.", diff)).toEqual([
		{ rule: "limitations", message: "Update the LIM-2 row in docs/LIMITATIONS.md when fixing it." },
	])
})
