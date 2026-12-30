import * as Schema from "effect/Schema"
import * as YAML from "yaml"
import { CreateAgentBody } from "@checkfu/sdk/Api"
import type { JsonAutomation } from "@checkfu/sdk/client"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { AutomationGraph } from "@checkfu/sdk/Schemas"
import { formatProjectLockfile, projectLockfileName } from "./Lockfile.ts"
import {
	agentProjectDefinition,
	canonicalProjectJson,
	lockedProjectJson,
	maxProjectSourceBytes,
	savedAutomationDefinition,
} from "./Project.ts"
import { parseYamlMapping } from "./Yaml.ts"

const markdownStart = /^---[ \t]*\r?\n/u
const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/mu
const jsonSchemaDialect = /^https?:\/\/json-schema\.org\/(?:[^/#]+\/)*schema(?:#.*)?$/u
const decodeAgent = Schema.decodeUnknownSync(CreateAgentBody, { onExcessProperty: "error" })

const normalizeProse = (text: string): string =>
	text
		.replaceAll(/\r\n?/gu, "\n")
		.replace(/^(?:[ \t]*\n)+/u, "")
		.trimEnd()

export const parseProjectDocument = (text: string, format: "mapping" | "markdown" | "auto") => {
	if (
		text.length > maxProjectSourceBytes ||
		new TextEncoder().encode(text).byteLength > maxProjectSourceBytes
	) {
		throw new Error("Definition exceeds the 2 MiB limit.")
	}
	const raw = text.replace(/^\uFEFF/u, "")
	const header = format === "mapping" || !markdownStart.test(raw) ? null : frontmatter.exec(raw)
	const markdown = format === "markdown" || header !== null
	if (format === "markdown" && header === null && markdownStart.test(raw)) {
		throw new Error("Markdown frontmatter needs a closing --- line.")
	}
	const source = markdown ? (header?.[1] ?? "") : raw
	const mapping: Schema.JsonObject = source.trim() === "" ? {} : parseYamlMapping(source)
	const { type, $schema, ...body } = mapping
	const prose = markdown ? normalizeProse(raw.slice(header?.[0].length ?? 0)) : ""
	const isJsonSchema = typeof $schema === "string" && jsonSchemaDialect.test($schema)
	return { type, body, prose, hasFrontmatter: header !== null, isJsonSchema }
}

export const fillProjectProse = (
	body: Schema.JsonObject,
	prose: string,
	field: "system" | "description" | "initial_events",
): Schema.JsonObject => {
	if (prose === "") {
		return body
	}
	if (Object.hasOwn(body, field)) {
		throw new Error(`Set ${field} in frontmatter or in the Markdown body.`)
	}
	const value =
		field === "initial_events"
			? [{ type: "user.message", content: [{ type: "text", text: prose }] }]
			: prose
	return Object.fromEntries([...Object.entries(body), [field, value]])
}

export const parseAgentDefinition = (text: string): CreateAgentBody => {
	const { type, body, prose } = parseProjectDocument(text, "auto")
	if (type !== undefined && type !== "agent") {
		throw new Error("Expected an agent definition.")
	}
	return decodeAgent(fillProjectProse(body, prose, "system"))
}

const decodeAutomationGraph = Schema.decodeUnknownSync(AutomationGraph, {
	onExcessProperty: "error",
})

export const parseAutomationGraph = (text: string): AutomationGraph =>
	decodeAutomationGraph(parseProjectDocument(text, "mapping").body)

export const automationGraphYaml = (graph: typeof AutomationGraph.Encoded): string =>
	YAML.stringify(graph, { lineWidth: 0 })

export const agentDefinitionYaml = ({
	name,
	replies_only,
	model,
	description,
	metadata,
	system,
	mcp_servers,
	tools,
	skills,
	subagents,
	requires_action_timeout_seconds,
	git_identity,
	default_model_spend_limit_micro_usd,
	memory_stores,
	turn_timeout_seconds,
	stream_idle_timeout_seconds,
	max_identical_tool_calls,
	max_tool_calls_per_turn,
	handoff_tools,
}: CreateAgentBody): string =>
	YAML.stringify(
		{
			name,
			...(replies_only === undefined ? {} : { replies_only }),
			model:
				typeof model === "string"
					? model
					: model.provider_credential_id === undefined &&
						  model.effort === undefined &&
						  model.fallbacks === undefined
						? model.id
						: model,
			...(description === undefined || description === null ? {} : { description }),
			...(system === undefined || system === null ? {} : { system }),
			...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
			...(mcp_servers?.length ? { mcp_servers } : {}),
			...(tools?.length ? { tools } : {}),
			...(skills?.length ? { skills } : {}),
			...(subagents ? { subagents } : {}),
			...(requires_action_timeout_seconds === undefined ? {} : { requires_action_timeout_seconds }),
			...(git_identity === undefined ? {} : { git_identity }),
			...(default_model_spend_limit_micro_usd === undefined
				? {}
				: { default_model_spend_limit_micro_usd }),
			...(memory_stores?.length ? { memory_stores } : {}),
			...(turn_timeout_seconds === undefined ? {} : { turn_timeout_seconds }),
			...(stream_idle_timeout_seconds === undefined ? {} : { stream_idle_timeout_seconds }),
			...(max_identical_tool_calls === undefined ? {} : { max_identical_tool_calls }),
			...(max_tool_calls_per_turn === undefined ? {} : { max_tool_calls_per_turn }),
			...(handoff_tools?.length ? { handoff_tools } : {}),
		},
		{ lineWidth: 0 },
	)

const agentDefinitionMarkdown = (body: CreateAgentBody): string => {
	const { system } = body
	const inline =
		system === undefined || system === null || system === "" || normalizeProse(system) !== system
	const markdown = inline
		? `---\n${agentDefinitionYaml(body)}---\n`
		: `---\n${agentDefinitionYaml({ ...body, system: null })}---\n\n${system}\n`
	return /\p{Surrogate}/u.test(markdown) ? `---\n${JSON.stringify(body)}\n---\n` : markdown
}

const nameStem = (name: string, fallback: string): string =>
	name
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/gu, "-")
		.replaceAll(/^-|-$/gu, "")
		.slice(0, 80)
		.replace(/-$/u, "") || fallback

const projectFiles = async (
	id: string,
	kind: "agent" | "automation",
	stem: string,
	file: string,
	definition: { readonly kind: string; readonly body: object },
	baseUrl: string,
	text: string,
	workspaceId?: WorkspaceId,
) => {
	const hash = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(lockedProjectJson(definition)),
	)
	const lock = {
		...(workspaceId === undefined
			? { version: 1 as const }
			: { version: 3 as const, workspace_id: workspaceId }),
		base_url: baseUrl,
		resources: {
			[`./${file}`]: {
				kind,
				id,
				hash: Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join(
					"",
				),
			},
		},
	}
	return {
		stem,
		files: { [file]: text, [projectLockfileName]: formatProjectLockfile(lock) },
		definitionFile: file,
	}
}

export const agentProjectFiles = (
	agent: CreateAgentBody & { readonly id: string },
	baseUrl: string,
	workspaceId?: WorkspaceId,
) => {
	const stem = nameStem(agent.name, "agent")
	const definition = agentProjectDefinition(agent)
	const apiUrl = baseUrl.replace(/\/+$/u, "")
	return projectFiles(
		agent.id,
		definition.kind,
		stem,
		`agents/${stem}.md`,
		definition,
		apiUrl,
		agentDefinitionMarkdown(definition.body).replace(
			"---\n",
			`---\n# yaml-language-server: $schema=${apiUrl}/schemas/apply/agent.json\n`,
		),
		workspaceId,
	)
}

export const automationProjectFiles = (
	automation: JsonAutomation,
	baseUrl: string,
	workspaceId?: WorkspaceId,
) => {
	if (automation.archived_at !== null) {
		throw new Error("Archived automations cannot be exported.")
	}
	const definition = savedAutomationDefinition(automation)
	const stem = `${nameStem(automation.name, "automation")}--${automation.id}`
	const apiUrl = baseUrl.replace(/\/+$/u, "")
	const text = YAML.stringify({ type: definition.kind, ...definition.body }, { lineWidth: 0 })
	const parsed = parseProjectDocument(text, "mapping")
	// The file shows what is saved, also where a request would be asked for another value.
	if (canonicalProjectJson(parsed.body) !== canonicalProjectJson(definition.body)) {
		throw new Error("The exported definition does not match the saved automation.")
	}
	return projectFiles(
		automation.id,
		definition.kind,
		stem,
		`automations/${stem}.yaml`,
		definition,
		apiUrl,
		`# yaml-language-server: $schema=${apiUrl}/schemas/apply/automation.json\n${text}`,
		workspaceId,
	)
}
