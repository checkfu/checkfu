import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { groupNames, groups } from "./Journeys.ts"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
const workflowsDir = join(repoRoot, ".github/workflows")
const knownGroups = new Set<string>(groupNames)

const StringArray = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const BudgetRecord = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Struct({}))),
)
const MatrixGroups = Schema.decodeUnknownOption(
	Schema.Struct({
		leg: Schema.optionalKey(
			Schema.Array(Schema.Struct({ group: Schema.optionalKey(Schema.String) })),
		),
		group: Schema.optionalKey(Schema.Array(Schema.String)),
	}),
)
const GroupOptions = Schema.decodeUnknownOption(
	Schema.Struct({
		options: Schema.Array(Schema.String),
	}),
)

const workflowFiles = () =>
	readdirSync(workflowsDir)
		.filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
		.toSorted()

const visitYaml = (
	value: unknown,
	onEntry: (key: string | undefined, node: unknown) => void,
	key?: string,
): void => {
	onEntry(key, value)
	if (Array.isArray(value)) {
		for (const item of value) {
			visitYaml(item, onEntry)
		}
		return
	}
	if (typeof value === "object" && value !== null) {
		for (const [childKey, childValue] of Object.entries(value)) {
			visitYaml(childValue, onEntry, childKey)
		}
	}
}

const LOCAL_FILE_PATH_RE =
	/(?:^|[\s"'`(=])(\.?\/?(?:\.github|tools|apps|packages)\/[A-Za-z0-9._/-]+\.(?:ts|tsx|mts|cts|js|mjs|cjs|sh|yml|yaml|json))(?=$|[\s"'`),;:])/gu
const CWD_PREFIX_RE = /(?:^|[\s(])(?:cd|--cwd)\s+((?:apps|packages|tools)\/[A-Za-z0-9._/-]+)/u
const RELATIVE_TEST_RE =
	/(?:^|[\s"'`])(test\/[A-Za-z0-9._/-]+\.(?:ts|tsx|mts|cts|js|mjs|cjs))(?=$|[\s"'`),;:])/gu
const VERIFY_LITERAL_RE = /\bbun\s+run\s+verify\s+([^\s;|&]+)/gu
const MATRIX_GROUP_LIST_RE = /fromJSON\('(\[[^\]]+\])'\)\s*,\s*matrix\.group/gu

it("resolves every local action, script, and file path referenced in GitHub workflows", () => {
	const files = workflowFiles()
	expect(files.length).toBeGreaterThan(0)

	const missing: Array<string> = []

	for (const file of files) {
		const doc: unknown = parse(readFileSync(join(workflowsDir, file), "utf8"))

		visitYaml(doc, (key, node) => {
			if (typeof node !== "string") {
				return
			}

			if (key === "uses" && node.startsWith("./")) {
				const rel = node.slice(2)
				const abs = join(repoRoot, rel)
				if (!existsSync(abs)) {
					missing.push(`${file}: uses ${node}`)
				} else if (
					statSync(abs).isDirectory() &&
					!existsSync(join(abs, "action.yml")) &&
					!existsSync(join(abs, "action.yaml"))
				) {
					missing.push(`${file}: action directory missing action.yml (${node})`)
				}
			}

			for (const match of node.matchAll(LOCAL_FILE_PATH_RE)) {
				const raw = match[1]
				if (raw === undefined) {
					continue
				}
				const rel = raw.replace(/^\.\//u, "")
				if (!existsSync(join(repoRoot, rel))) {
					missing.push(`${file}: ${raw}`)
				}
			}

			for (const line of node.split("\n")) {
				const cwdMatch = CWD_PREFIX_RE.exec(line)
				if (cwdMatch?.[1] === undefined) {
					continue
				}
				const cwd = cwdMatch[1]
				for (const testMatch of line.matchAll(RELATIVE_TEST_RE)) {
					const relTest = testMatch[1]
					if (relTest === undefined) {
						continue
					}
					if (!existsSync(join(repoRoot, cwd, relTest))) {
						missing.push(`${file}: ${cwd}/${relTest}`)
					}
				}
			}
		})
	}

	expect(missing).toEqual([])
})

it("references only registered journey groups in GitHub workflows", () => {
	const unknown: Array<string> = []

	for (const file of workflowFiles()) {
		const doc: unknown = parse(readFileSync(join(workflowsDir, file), "utf8"))

		visitYaml(doc, (key, node) => {
			if (typeof node === "string") {
				for (const match of node.matchAll(VERIFY_LITERAL_RE)) {
					const token = match[1]?.replaceAll(/^["']|["']$/gu, "")
					if (
						token === undefined ||
						token === "all" ||
						token === "release" ||
						token === "workers" ||
						token.includes("$")
					) {
						continue
					}
					if (!knownGroups.has(token)) {
						unknown.push(`${file}: bun run verify ${token}`)
					}
				}

				for (const match of node.matchAll(MATRIX_GROUP_LIST_RE)) {
					const rawList = match[1]
					if (rawList === undefined) {
						continue
					}
					for (const item of StringArray(rawList)) {
						if (!knownGroups.has(item)) {
							unknown.push(`${file}: matrix.group list contains ${item}`)
						}
					}
				}

				if (key === "WORKERD_JOURNEY_BUDGETS") {
					for (const group of Object.keys(BudgetRecord(node))) {
						if (!knownGroups.has(group)) {
							unknown.push(`${file}: WORKERD_JOURNEY_BUDGETS.${group}`)
						}
					}
				}
			}

			if (key === "matrix") {
				const parsed = MatrixGroups(node)
				if (Option.isSome(parsed)) {
					for (const leg of parsed.value.leg ?? []) {
						if (leg.group !== undefined && !knownGroups.has(leg.group)) {
							unknown.push(`${file}: matrix.leg.group ${leg.group}`)
						}
					}
					for (const group of parsed.value.group ?? []) {
						if (!knownGroups.has(group)) {
							unknown.push(`${file}: matrix.group ${group}`)
						}
					}
				}
			}

			if (key === "group") {
				const parsed = GroupOptions(node)
				if (Option.isSome(parsed)) {
					for (const option of parsed.value.options) {
						if (option !== "all" && !knownGroups.has(option)) {
							unknown.push(`${file}: workflow_dispatch option ${option}`)
						}
					}
				}
			}
		})
	}

	expect(unknown).toEqual([])
})

it("lists only existing test files in every Journeys.ts group", () => {
	const missing: Array<string> = []

	for (const [name, group] of Object.entries(groups)) {
		expect(group.files.length, `group ${name} must not be empty`).toBeGreaterThan(0)
		for (const file of group.files) {
			const abs = join(repoRoot, group.cwd, file)
			if (extname(file) !== "") {
				if (!existsSync(abs)) {
					missing.push(`${name}: ${group.cwd}/${file}`)
				}
			} else {
				const dir = dirname(abs)
				const prefix = basename(abs)
				const matches = existsSync(dir)
					? readdirSync(dir).filter(
							(entry) => entry.startsWith(prefix) && entry.endsWith(".test.ts"),
						)
					: []
				if (matches.length === 0) {
					missing.push(`${name}: ${group.cwd}/${file}* (no matching .test.ts files)`)
				}
			}
		}
	}

	expect(missing).toEqual([])
})
