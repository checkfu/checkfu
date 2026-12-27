import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseSync, Visitor } from "oxc-parser"
import type { Node } from "oxc-parser"
import { listSourceFilesUnder, REPO_ROOT } from "./CheckDirectives.ts"

export const logFieldViolations = (file: string, source: string): ReadonlyArray<string> => {
	const violations: Array<string> = []
	const check = (key: Node) => {
		const name =
			key.type === "Identifier" ? key.name : key.type === "Literal" ? key.value : undefined
		if (
			typeof name === "string" &&
			/(?:Id|ID|[_-]id)$/u.test(name) &&
			!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*_id$/u.test(name)
		) {
			violations.push(`${file}:${source.slice(0, key.start).split("\n").length} ${name}`)
		}
	}
	const fields = (node: Node | undefined) => {
		if (node?.type !== "ObjectExpression") {
			return
		}
		for (const property of node.properties) {
			if (property.type === "Property" && (!property.computed || property.key.type === "Literal")) {
				check(property.key)
			}
		}
	}
	new Visitor({
		CallExpression({ callee, arguments: args }) {
			const first = args[0]
			if (
				callee.type === "Identifier" &&
				callee.name === "withObjectLogs" &&
				first?.type === "ArrowFunctionExpression"
			) {
				fields(first.body)
				return
			}
			if (
				callee.type !== "MemberExpression" ||
				callee.object.type !== "Identifier" ||
				callee.object.name !== "Effect" ||
				callee.property.type !== "Identifier"
			) {
				return
			}
			const method = callee.property.name
			if (method === "annotateLogs") {
				const key = args.length === 3 ? args[1] : first
				if (key?.type === "Literal") {
					check(key)
				} else {
					fields(args.at(-1))
				}
			} else if (/^log(?:Trace|Debug|Info|Warning|Error|Fatal)?$/u.test(method)) {
				args.forEach(fields)
			}
		},
	}).visit(parseSync(file, source, { preserveParens: false }).program)
	return violations
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	for (const file of listSourceFilesUnder(REPO_ROOT, "apps/api/src")) {
		const path = resolve(REPO_ROOT, file)
		if (!existsSync(path)) {
			continue
		}
		for (const problem of logFieldViolations(file, readFileSync(path, "utf8"))) {
			process.stderr.write(problem + " — use snake_case for log identity fields.\n")
			process.exitCode = 1
		}
	}
}
