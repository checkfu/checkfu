import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

export const REPO_ROOT = resolve(import.meta.dirname, "../../..")

export const KERNEL_PATHS = [
	"apps/api/src/Session/",
	"apps/api/src/Tenant/",
	"apps/api/src/Repo/",
	"apps/api/src/Pi/",
	"apps/api/src/Sqlite/",
	"packages/pi/src/Pi/",
	"packages/sdk/src/Api.ts",
] as const

export const SEPARATED_NON_KERNEL_PREFIXES = ["apps/app/", "apps/cli/", "apps/docs/"] as const

export interface DiffFileStat {
	readonly path: string
	readonly added: number
	readonly deleted: number
}

export interface PrPolicyViolation {
	readonly rule: "kernel-separation" | "limitations"
	readonly message: string
}

const escapeRegex = (text: string): string =>
	text.replaceAll(/[.+?^${}()|[\]\\]/gu, String.raw`\$&`)

const compileGitAttributesGlob = (pattern: string): RegExp => {
	const normalized = pattern.trim().replace(/^\/+/u, "")
	let regex = "^"
	let i = 0
	while (i < normalized.length) {
		if (normalized.startsWith("/**", i)) {
			regex += "(?:/.*)?$"
			return new RegExp(regex, "u")
		}
		if (normalized.startsWith("**/", i)) {
			regex += "(?:.*/)?"
			i += 3
			continue
		}
		if (normalized.startsWith("**", i)) {
			regex += ".*"
			i += 2
			continue
		}
		const ch = normalized[i]
		if (ch === "*") {
			regex += "[^/]*"
		} else if (ch !== undefined) {
			regex += escapeRegex(ch)
		}
		i += 1
	}
	regex += "$"
	return new RegExp(regex, "u")
}

/** Extracts `linguist-generated=true` (or `linguist-generated`) glob patterns from `.gitattributes`. */
export const parseGeneratedPatterns = (gitattributesContent: string): ReadonlyArray<RegExp> => {
	const patterns: Array<RegExp> = []
	for (const rawLine of gitattributesContent.split(/\r?\n/u)) {
		const line = rawLine.trim()
		if (line.length === 0 || line.startsWith("#")) {
			continue
		}
		const parts = line.split(/\s+/u)
		const pattern = parts[0]
		const attrs = parts.slice(1)
		if (
			pattern !== undefined &&
			attrs.some((attr) => attr === "linguist-generated" || attr === "linguist-generated=true")
		) {
			patterns.push(compileGitAttributesGlob(pattern))
		}
	}
	return patterns
}

export const loadGeneratedPatterns = (repoRoot: string = REPO_ROOT): ReadonlyArray<RegExp> => {
	const path = resolve(repoRoot, ".gitattributes")
	if (!existsSync(path)) {
		return []
	}
	return parseGeneratedPatterns(readFileSync(path, "utf8"))
}

export const isGeneratedPath = (
	filePath: string,
	generatedPatterns: ReadonlyArray<RegExp>,
): boolean => {
	const normalized = filePath.replaceAll("\\", "/")
	return generatedPatterns.some((pattern) => pattern.test(normalized))
}

export const isKernelPath = (filePath: string): boolean => {
	const normalized = filePath.replaceAll("\\", "/")
	return KERNEL_PATHS.some((entry) =>
		entry.endsWith("/") ? normalized.startsWith(entry) : normalized === entry,
	)
}

export const isSeparatedNonKernelPath = (filePath: string): boolean => {
	const normalized = filePath.replaceAll("\\", "/")
	return SEPARATED_NON_KERNEL_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

export const parseGitNumstat = (output: string): ReadonlyArray<DiffFileStat> => {
	const stats: Array<DiffFileStat> = []
	for (const rawLine of output.split(/\r?\n/u)) {
		if (rawLine.trim().length === 0) {
			continue
		}
		const parts = rawLine.split("\t")
		const rawAdded = parts[0]
		const rawDeleted = parts[1]
		const rawPath = parts.slice(2).join("\t")
		if (rawAdded === undefined || rawDeleted === undefined || rawPath.length === 0) {
			continue
		}
		// Binary files report "-" for added/deleted; count 0 hand-written lines while keeping the path for kernel separation.
		const added = rawAdded === "-" ? 0 : Number.parseInt(rawAdded, 10)
		const deleted = rawDeleted === "-" ? 0 : Number.parseInt(rawDeleted, 10)
		// Normalize git rename syntax (`a/{old => new}/b` or `old => new`) to the destination path.
		const normalizedPath = rawPath
			.replaceAll(/\{[^{}]*=>\s*([^{}]*)\}/gu, "$1")
			.replace(/^.*\s=>\s/u, "")
			.replaceAll("//", "/")
		stats.push({
			path: normalizedPath,
			added: Number.isFinite(added) ? added : 0,
			deleted: Number.isFinite(deleted) ? deleted : 0,
		})
	}
	return stats
}

export const evaluatePrPolicy = (input: {
	readonly files: ReadonlyArray<DiffFileStat>
	readonly generatedPatterns: ReadonlyArray<RegExp>
}): ReadonlyArray<PrPolicyViolation> => {
	const violations: Array<PrPolicyViolation> = []

	const handWrittenFiles = input.files.filter(
		(file) => !isGeneratedPath(file.path, input.generatedPatterns),
	)

	const touchedKernel = handWrittenFiles.filter((file) => isKernelPath(file.path))
	const touchedNonKernelApps = handWrittenFiles.filter((file) =>
		isSeparatedNonKernelPath(file.path),
	)
	if (touchedKernel.length > 0 && touchedNonKernelApps.length > 0) {
		violations.push({
			rule: "kernel-separation",
			message: [
				"Pull request mixes kernel paths with hand-written changes under apps/app, apps/cli, or apps/docs.",
				`  Kernel files (${touchedKernel.length}): ${touchedKernel.map((f) => f.path).join(", ")}`,
				`  Non-kernel app files (${touchedNonKernelApps.length}): ${touchedNonKernelApps.map((f) => f.path).join(", ")}`,
				"Split kernel changes from app/cli/docs changes (generated outputs in .gitattributes are allowed alongside kernel PRs).",
			].join("\n"),
		})
	}

	return violations
}

export const checkLimitationFixes = (
	body: string,
	diff: string,
): ReadonlyArray<PrPolicyViolation> => {
	const fixes = new Set(
		Array.from(body.matchAll(/\b(?:fixes|closes|resolves)\s+(LIM-\d+)\b/giu), (match) =>
			match[1]?.toUpperCase(),
		),
	)
	const changes = new Set(Array.from(diff.matchAll(/^\+\| (LIM-\d+) \|/gmu), (match) => match[1]))
	return Array.from(fixes)
		.filter((id) => !changes.has(id))
		.map((id) => ({
			rule: "limitations",
			message: `Update the ${id} row in docs/LIMITATIONS.md when fixing it.`,
		}))
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename

if (isMain) {
	const baseRef = process.env["PR_BASE_REF"] ?? process.argv[2] ?? "HEAD^1"
	const headRef = process.env["PR_HEAD_REF"] ?? process.argv[3] ?? "HEAD"
	const numstat = execFileSync("git", ["diff", "--numstat", `${baseRef}...${headRef}`], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	})
	const files = parseGitNumstat(numstat)
	const generatedPatterns = loadGeneratedPatterns(REPO_ROOT)
	const ledgerDiff = execFileSync(
		"git",
		["diff", "--unified=0", `${baseRef}...${headRef}`, "--", "docs/LIMITATIONS.md"],
		{ cwd: REPO_ROOT, encoding: "utf8" },
	)
	const violations = [
		...evaluatePrPolicy({ files, generatedPatterns }),
		...checkLimitationFixes(process.env["PR_BODY"] ?? "", ledgerDiff),
	]
	if (violations.length > 0) {
		for (const violation of violations) {
			process.stderr.write(`[pr-policy:${violation.rule}] ${violation.message}\n`)
		}
		process.exit(1)
	}
	process.stdout.write(`pr-policy: ok (${files.length} changed files)\n`)
}
