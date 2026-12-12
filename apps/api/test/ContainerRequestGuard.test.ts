import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { HOSTED_CONTAINER_REQUEST_SCHEMAS } from "../src/Workspace/WorkspaceAgentBridge.ts"

const FORBIDDEN_FIELD_RE =
	/(?:^|_)(?:auth|token|secret|password|credential|bearer|cookie|api_?key|presign(?:ed)?|signed|signature|archive_?url|seed_?url|repo_?endpoint|endpoint_?url|headers)(?:$|_)|(?:Auth|Token|Secret|Password|Credential|Presign|Signed|Signature|ArchiveUrl|ArchiveURL|SeedUrl|SeedURL|RepoEndpoint|EndpointUrl|EndpointURL)/u

const readWorkspaceFile = (relativeFromTest: string): string =>
	readFileSync(fileURLToPath(new URL(relativeFromTest, import.meta.url)), "utf8")

const extractTypeScriptPropertyNames = (
	source: string,
	blockAnchor: string,
): ReadonlyArray<string> => {
	const start = source.indexOf(blockAnchor)
	if (start === -1) {
		throw new Error(`Could not locate ${blockAnchor}`)
	}
	const openBrace = source.indexOf("{", start)
	if (openBrace === -1) {
		throw new Error(`Could not locate opening brace for ${blockAnchor}`)
	}
	let depth = 0
	let end = -1
	for (let i = openBrace; i < source.length; i += 1) {
		const ch = source[i]
		if (ch === "{") {
			depth += 1
		} else if (ch === "}") {
			depth -= 1
			if (depth === 0) {
				end = i
				break
			}
		}
	}
	if (end === -1) {
		throw new Error(`Unbalanced braces for ${blockAnchor}`)
	}
	const body = source.slice(openBrace + 1, end)
	const names: Array<string> = []
	for (const match of body.matchAll(/^\s*(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\??\s*:/gmu)) {
		const name = match[1]
		if (name !== undefined) {
			names.push(name)
		}
	}
	return names
}

const extractGoStructFields = (
	source: string,
	structName: string,
): ReadonlyArray<{ readonly goName: string; readonly jsonName: string | undefined }> => {
	const match = new RegExp(`type\\s+${structName}\\s+struct\\s*\\{([\\s\\S]*?)\\n\\}`, "u").exec(
		source,
	)
	if (match === null) {
		throw new Error(`Could not locate Go struct ${structName}`)
	}
	const body = match[1] ?? ""
	const fields: Array<{ readonly goName: string; readonly jsonName: string | undefined }> = []
	for (const line of body.split("\n")) {
		const trimmed = line.trim()
		if (trimmed === "" || trimmed.startsWith("//")) {
			continue
		}
		const fieldMatch = /^([A-Z][A-Za-z0-9_]*)\s+\S+(?:\s+`json:"([^",]+))?/u.exec(trimmed)
		if (fieldMatch !== null && fieldMatch[1] !== undefined) {
			fields.push({ goName: fieldMatch[1], jsonName: fieldMatch[2] })
		}
	}
	return fields
}

describe("hosted container request capability guard", () => {
	it("forbids credential, endpoint, or signed-URL fields in hosted container request schemas", () => {
		const violations: Array<string> = []
		for (const [requestName, schema] of Object.entries(HOSTED_CONTAINER_REQUEST_SCHEMAS)) {
			const keys = Object.keys(schema.fields)
			expect(keys.length).toBeGreaterThan(0)
			for (const key of keys) {
				if (FORBIDDEN_FIELD_RE.test(key)) {
					violations.push(`${requestName}.${key}`)
				}
			}
		}
		expect(violations).toEqual([])
	})

	it("forbids credential, endpoint, or signed-URL fields in TypeScript host-to-container contracts", () => {
		const bridgeSource = readWorkspaceFile("../src/Workspace/WorkspaceAgentBridge.ts")
		const machineSource = readWorkspaceFile("../src/Workspace/WorkspaceMachine.ts")

		const checkedBlocks: ReadonlyArray<{
			readonly label: string
			readonly source: string
			readonly anchor: string
		}> = [
			{
				label: "WorkspaceAgentBridge.WorkspaceAgentClient",
				source: bridgeSource,
				anchor: "export interface WorkspaceAgentClient",
			},
			{
				label: "WorkspaceAgentBridge.commitWorkspaceBeforeStep",
				source: bridgeSource,
				anchor: "export const commitWorkspaceBeforeStep = async (input:",
			},
			{
				label: "WorkspaceMachine.WorkspaceAgentSyncConfig",
				source: machineSource,
				anchor: "export interface WorkspaceAgentSyncConfig",
			},
		]

		const violations: Array<string> = []
		for (const block of checkedBlocks) {
			const names = extractTypeScriptPropertyNames(block.source, block.anchor)
			expect(names.length).toBeGreaterThan(0)
			for (const name of names) {
				if (FORBIDDEN_FIELD_RE.test(name)) {
					violations.push(`${block.label}.${name}`)
				}
			}
		}
		expect(violations).toEqual([])
	})

	it("forbids credential, endpoint, or signed-URL fields in Go workspace-agent request structs", () => {
		const syncerSource = readWorkspaceFile(
			"../../../packages/pi/container/workspace-agent/internal/syncer/syncer.go",
		)
		const depcacheSource = readWorkspaceFile(
			"../../../packages/pi/container/workspace-agent/internal/depcache/depcache.go",
		)

		const structs: ReadonlyArray<{ readonly source: string; readonly name: string }> = [
			{ source: syncerSource, name: "HydrateRequest" },
			{ source: syncerSource, name: "CommitRequest" },
			{ source: depcacheSource, name: "RestoreRequest" },
			{ source: depcacheSource, name: "SaveRequest" },
		]

		const violations: Array<string> = []
		for (const entry of structs) {
			const fields = extractGoStructFields(entry.source, entry.name)
			expect(fields.length).toBeGreaterThan(0)
			for (const field of fields) {
				if (FORBIDDEN_FIELD_RE.test(field.goName)) {
					violations.push(`${entry.name}.${field.goName}`)
				}
				if (field.jsonName !== undefined && FORBIDDEN_FIELD_RE.test(field.jsonName)) {
					violations.push(`${entry.name}[json:${field.jsonName}]`)
				}
			}
		}
		expect(violations).toEqual([])
	})
})
