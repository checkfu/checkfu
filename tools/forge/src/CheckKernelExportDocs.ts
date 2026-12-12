import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseSync } from "oxc-parser"
import { KERNEL_PATHS, REPO_ROOT } from "./CheckPrPolicy.ts"

/**
 * Kernel path prefixes currently enforced for documented exports.
 * Expanded PR-by-PR until all `KERNEL_PATHS` are covered unconditionally.
 */
export const ENFORCED_KERNEL_DOC_PATHS: ReadonlyArray<string> = [
	"apps/api/src/Sqlite/",
	"apps/api/src/Repo/",
	"apps/api/src/Pi/",
	"packages/pi/src/Pi/",
]

export interface MissingExportDoc {
	readonly file: string
	readonly line: number
	readonly name: string
}

const lineNumberAt = (source: string, offset: number): number => {
	let line = 1
	for (let index = 0; index < offset && index < source.length; index += 1) {
		if (source.charCodeAt(index) === 0x0a) {
			line += 1
		}
	}
	return line
}

const extractExportName = (source: string, start: number): string => {
	const snippet = source.slice(start, start + 120).split("\n")[0] ?? ""
	const match =
		/^export\s+(?:default\s+)?(?:async\s+)?(?:const|let|var|function|class|interface|type|enum)\s+([A-Za-z0-9_$]+)/u.exec(
			snippet,
		)
	if (match?.[1] !== undefined) {
		return match[1]
	}
	if (snippet.startsWith("export default")) {
		return "default"
	}
	return snippet.trim()
}

/** Finds top-level exported declarations in a TypeScript file that lack a preceding JSDoc comment. */
export const findMissingExportDocsInSource = (
	file: string,
	source: string,
): ReadonlyArray<MissingExportDoc> => {
	const parsed = parseSync(file, source)
	const docComments = parsed.comments.filter(
		(comment) =>
			comment.type === "Block" &&
			comment.value.startsWith("*") &&
			comment.value.replaceAll(/[*/\s]/gu, "").length > 0,
	)

	const violations: Array<MissingExportDoc> = []
	for (const statement of parsed.program.body) {
		if (
			statement.type !== "ExportNamedDeclaration" &&
			statement.type !== "ExportDefaultDeclaration"
		) {
			continue
		}
		if (statement.type === "ExportNamedDeclaration" && statement.declaration === null) {
			continue
		}
		const hasDoc = docComments.some(
			(comment) =>
				comment.end <= statement.start &&
				source.slice(comment.end, statement.start).trim().length === 0,
		)
		if (!hasDoc) {
			violations.push({
				file,
				line: lineNumberAt(source, statement.start),
				name: extractExportName(source, statement.start),
			})
		}
	}
	return violations
}

const matchesAnyPath = (filePath: string, paths: ReadonlyArray<string>): boolean => {
	const normalized = filePath.replaceAll("\\", "/")
	return paths.some((entry) =>
		entry.endsWith("/") ? normalized.startsWith(entry) : normalized === entry,
	)
}

/** Lists tracked TypeScript files under the configured kernel paths. */
export const listKernelDocFiles = (
	repoRoot: string = REPO_ROOT,
	paths: ReadonlyArray<string> = ENFORCED_KERNEL_DOC_PATHS,
): ReadonlyArray<string> =>
	execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
		cwd: repoRoot,
		encoding: "utf8",
	})
		.split("\0")
		.filter((entry) => entry.endsWith(".ts") && matchesAnyPath(entry, paths))

/** Checks every tracked kernel file under `paths` for documented exports. */
export const checkKernelExportDocs = (
	repoRoot: string = REPO_ROOT,
	paths: ReadonlyArray<string> = ENFORCED_KERNEL_DOC_PATHS,
): ReadonlyArray<MissingExportDoc> => {
	const violations: Array<MissingExportDoc> = []
	for (const relPath of listKernelDocFiles(repoRoot, paths)) {
		const absPath = resolve(repoRoot, relPath)
		if (!existsSync(absPath)) {
			continue
		}
		violations.push(...findMissingExportDocsInSource(relPath, readFileSync(absPath, "utf8")))
	}
	return violations
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename

if (isMain) {
	const paths = process.argv.includes("--all") ? KERNEL_PATHS : ENFORCED_KERNEL_DOC_PATHS
	const violations = checkKernelExportDocs(REPO_ROOT, paths)
	if (violations.length > 0) {
		for (const violation of violations) {
			process.stderr.write(
				`kernel-export-docs: ${violation.file}:${violation.line} export "${violation.name}" is missing a /** ... */ JSDoc comment.\n`,
			)
		}
		process.exit(1)
	}
	process.stdout.write(
		`kernel-export-docs: ok (${listKernelDocFiles(REPO_ROOT, paths).length} files)\n`,
	)
}
