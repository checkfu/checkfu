import { isWorkflowListReference } from "@checkfu/domain/Automation/Graph"
import {
	AutomationHttpNode,
	AutomationResourceAction,
	MAX_AUTOMATION_CODE_LENGTH,
	MAX_AUTOMATION_CODE_TIMEOUT_SECONDS,
	MAX_AUTOMATION_SCRIPT_TIMEOUT_SECONDS,
	MAX_AUTOMATION_EACH_CONCURRENCY,
	MAX_AUTOMATION_EACH_ITEMS,
	MAX_AUTOMATION_TEMPLATE_LENGTH,
} from "@checkfu/sdk/Schemas"
import type { AutomationGraph, AutomationNode } from "@checkfu/sdk/Schemas"
import { Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import type { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import {
	ChildDraft,
	childDraftOf,
	childNodeOf,
	emptyChildDraft,
	workflowChildFields,
} from "./WorkflowChildEditor.ts"
import {
	allowsHttpBody,
	httpUrlProblem,
	parseHttpHeaders,
	workflowHttpFields,
} from "./WorkflowHttpEditor.ts"
import {
	McpDraft,
	emptyMcpDraft,
	mcpDraftOf,
	mcpNodeOf,
	workflowMcpFields,
} from "./WorkflowMcpEditor.ts"
import {
	OpenApiDraft,
	emptyOpenApiDraft,
	openApiDraftOf,
	openApiNodeOf,
	workflowOpenApiFields,
} from "./WorkflowOpenApiEditor.ts"
import type { WorkflowSampleField } from "./WorkflowSampleArgument.ts"
import { workflowScriptSource } from "./WorkflowScriptSource.ts"
import { ScriptToolsFields, WorkflowScriptTools } from "./WorkflowScriptTools.ts"
import {
	ResourceDraft,
	ResourceStepKind,
	emptyResourceDraft,
	resourceDraftOf,
	resourceNodeOf,
	resourceStepKindOf,
	resourceStepLabels,
	workflowResourceFields,
} from "./WorkflowResourceEditor.ts"

type EachNode = Extract<typeof AutomationNode.Encoded, { type: "each" }>
type Action = EachNode["do"]
const { then: _then, guard: _guard, headers: _headers, ...httpFields } = AutomationHttpNode.fields
const HttpAction = Schema.toEncoded(Schema.Struct({ ...httpFields, url: Schema.String }))
const Kind = Schema.Literals([
	"code",
	"http",
	"mcp",
	"openapi",
	"run",
	...ResourceStepKind.literals,
])
type Kind = typeof Kind.Type

export const EachDraft = Schema.Struct({
	items: Schema.String,
	limit: Schema.String,
	concurrency: Schema.String,
	action: Kind,
	script: Schema.String,
	timeout: Schema.String,
	...ScriptToolsFields,
	http: HttpAction,
	headers: Schema.String,
	mcp: McpDraft,
	openapi: OpenApiDraft,
	child: Schema.optionalKey(ChildDraft),
	resource: Schema.optionalKey(ResourceDraft),
})
type EachDraft = typeof EachDraft.Type

const eachActionLabels: Record<Kind, string> = {
	code: "Script",
	http: "HTTP request",
	mcp: "MCP tool",
	openapi: "OpenAPI operation",
	run: "Run another Automation",
	...resourceStepLabels,
}

export const emptyEachDraft: EachDraft = {
	items: "{{trigger.body.items}}",
	limit: "",
	concurrency: "",
	action: "code",
	script: "return trigger.item;",
	timeout: "",
	http: { type: "http", method: "GET", url: "" },
	headers: "",
	mcp: emptyMcpDraft,
	openapi: emptyOpenApiDraft,
}

const wholeNumber = (input: string, max: number) => {
	const text = input.trim()
	const value = Number(text)
	return text === ""
		? null
		: /^[0-9]+$/u.test(text) && value >= 1 && value <= max
			? value
			: undefined
}

const inlineAction = <A extends { readonly then: unknown; readonly guard?: unknown }>({
	then: _then,
	guard: _guard,
	...action
}: A) => action

const scriptTimeoutLimit = (tools: EachDraft["tools"]) =>
	Object.keys(tools ?? {}).length === 0
		? MAX_AUTOMATION_CODE_TIMEOUT_SECONDS
		: MAX_AUTOMATION_SCRIPT_TIMEOUT_SECONDS

const eachResourceDraft = (draft: EachDraft, kind: ResourceStepKind) =>
	draft.resource?.kind === kind ? draft.resource : emptyResourceDraft(kind)
const readInlineResource = Schema.decodeUnknownOption(AutomationResourceAction)

function actionOf(draft: EachDraft, parent: string): Action | undefined {
	switch (draft.action) {
		case "code": {
			const timeout = wholeNumber(draft.timeout, scriptTimeoutLimit(draft.tools))
			return draft.script.trim() === "" ||
				draft.script.length > MAX_AUTOMATION_CODE_LENGTH ||
				timeout === undefined
				? undefined
				: {
						type: "code",
						script: draft.script,
						...(timeout === null ? {} : { timeout }),
						...(draft.tools === undefined ? {} : { tools: draft.tools }),
						...(draft.max_calls === undefined ? {} : { max_calls: draft.max_calls }),
					}
		}
		case "http": {
			const { headers } = parseHttpHeaders(draft.headers)
			if (headers === undefined || httpUrlProblem(draft.http.url) !== undefined) {
				return undefined
			}
			const { body, ...request } = draft.http
			return {
				...request,
				...(Object.keys(headers).length === 0 ? {} : { headers }),
				...(allowsHttpBody(request.method) && body !== undefined ? { body } : {}),
			}
		}
		case "mcp": {
			const node = mcpNodeOf(draft.mcp)
			return node === undefined ? undefined : inlineAction(node)
		}
		case "openapi": {
			const node = openApiNodeOf(draft.openapi)
			return node === undefined ? undefined : inlineAction(node)
		}
		case "run": {
			const node = childNodeOf(draft.child ?? emptyChildDraft, parent)
			return node === undefined ? undefined : inlineAction(node)
		}
		default: {
			const node = resourceNodeOf(eachResourceDraft(draft, draft.action))
			const decoded = readInlineResource(node === undefined ? undefined : inlineAction(node))
			return decoded._tag === "Some" ? decoded.value : undefined
		}
	}
}

export function eachNodeOf(draft: EachDraft, parent: string): EachNode | undefined {
	const items = draft.items.trim()
	const limit = wholeNumber(draft.limit, MAX_AUTOMATION_EACH_ITEMS)
	const concurrency = wholeNumber(draft.concurrency, MAX_AUTOMATION_EACH_CONCURRENCY)
	const action = actionOf(draft, parent)
	return !isWorkflowListReference(items) ||
		items.length > MAX_AUTOMATION_TEMPLATE_LENGTH ||
		limit === undefined ||
		concurrency === undefined ||
		((draft.action === "sessions" || draft.action === "run") &&
			concurrency !== null &&
			concurrency !== 1) ||
		action === undefined
		? undefined
		: {
				type: "each",
				items,
				...(limit === null ? {} : { max_items: limit }),
				...(concurrency === null ? {} : { concurrency }),
				do: action,
				then: { out: null, error: null },
			}
}

const actionKind = (action: Action): Kind =>
	action.type === "tool"
		? action.target.type
		: action.type === "http" || action.type === "code" || action.type === "run"
			? action.type
			: resourceStepKindOf(action)
export const eachSummary = (node: EachNode) => eachActionLabels[actionKind(node.do)]

export function eachDraftOf(node: EachNode): EachDraft {
	const action = node.do
	const draft = {
		...emptyEachDraft,
		items: node.items,
		limit: node.max_items === undefined ? "" : String(node.max_items),
		concurrency: node.concurrency === undefined ? "" : String(node.concurrency),
		action: actionKind(action),
	}
	if (action.type === "http") {
		const { headers, ...http } = action
		return {
			...draft,
			http,
			headers: Object.entries(headers ?? {})
				.map(([name, value]) => `${name}: ${value}`)
				.join("\n"),
		}
	}
	if (action.type === "code") {
		return {
			...draft,
			script: action.script,
			timeout: action.timeout === undefined ? "" : String(action.timeout),
			...(action.tools === undefined ? {} : { tools: action.tools }),
			...(action.max_calls === undefined ? {} : { max_calls: action.max_calls }),
		}
	}
	if (action.type === "run") {
		return { ...draft, child: childDraftOf(action) }
	}
	if (action.type !== "tool") {
		return { ...draft, resource: resourceDraftOf(action) }
	}
	const then = { out: null, error: null }
	return action.target.type === "mcp"
		? { ...draft, mcp: mcpDraftOf({ ...action, target: action.target, then }) }
		: { ...draft, openapi: openApiDraftOf({ ...action, target: action.target, then }) }
}

const styles = stylex.create({
	limits: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 11rem), 1fr))",
		gap: space.sm,
	},
	action: { display: "grid", gap: space.sm, minWidth: 0 },
})

export function workflowEachFields<M>(
	h: Html.H<M>,
	id: string,
	parent: string,
	draft: EachDraft,
	busy: boolean,
	edit: (next: EachDraft) => M,
	samples: {
		readonly lists: ReadonlyArray<string>
		readonly fields: ReadonlyArray<WorkflowSampleField>
	},
	connections: AutomationGraph["connections"],
) {
	const field = `workflow-${id}`
	const items = draft.items.trim()
	const validItems =
		isWorkflowListReference(items) && items.length <= MAX_AUTOMATION_TEMPLATE_LENGTH
	const integer = (
		key: "limit" | "concurrency" | "timeout",
		label: string,
		max: number,
		description: string,
	) => {
		const bad = wholeNumber(draft[key], max) === undefined
		return Field(
			h,
			{
				id: `${field}-${key}`,
				label,
				description,
				...(bad ? { error: `Use a whole number from 1 to ${max}.` } : {}),
			},
			(attrs) => [
				Input(h, { invalid: bad })
					.attrs({ ...attrs, inputmode: "numeric" })
					.value(draft[key])
					.disabled(busy)
					.on("input", ({ value }) => edit({ ...draft, [key]: value })),
			],
		)
	}
	const actionFields = () => {
		switch (draft.action) {
			case "code":
				return [
					workflowScriptSource(
						h,
						`${id}-action`,
						draft.script,
						"Read the current item from trigger.item and its zero-based index from trigger.index. Return a JSON value.",
						draft.script.trim() === "" ? "Enter a script." : undefined,
						busy,
						(script) => edit({ ...draft, script }),
					),
					WorkflowScriptTools(h, {
						key: `${id}-action`,
						props: {
							field: `${field}-script-tool`,
							busy,
							...(connections === undefined ? {} : { connections }),
							...(draft.tools === undefined ? {} : { tools: draft.tools }),
							...(draft.max_calls === undefined ? {} : { max_calls: draft.max_calls }),
						},
						onEmit: {
							Changed: ({ _tag, ...settings }) => {
								const { tools: _tools, max_calls: _limit, ...other } = draft
								return edit({ ...other, ...settings })
							},
						},
					}),
					integer(
						"timeout",
						"Script timeout (seconds)",
						scriptTimeoutLimit(draft.tools),
						"Defaults to 5 seconds.",
					),
				]
			case "http":
				return workflowHttpFields(
					h,
					`${id}-action`,
					{ ...draft.http, then: { out: null, error: null } },
					draft.headers,
					busy,
					(next) => {
						const { headers: _parsed, ...http } = inlineAction(next)
						return edit({ ...draft, http })
					},
					(headers) => edit({ ...draft, headers }),
					(method) => {
						const { retry, ...http } = draft.http
						return edit({
							...draft,
							http: {
								...http,
								method,
								...(allowsHttpBody(method) || retry === undefined ? {} : { retry }),
							},
						})
					},
					samples.fields,
				)
			case "mcp":
				return workflowMcpFields(
					h,
					`${field}-action`,
					draft.mcp,
					busy,
					(mcp) => edit({ ...draft, mcp }),
					true,
					samples.fields,
					connections,
				)
			case "openapi":
				return workflowOpenApiFields(
					h,
					`${field}-action`,
					draft.openapi,
					busy,
					(openapi) => edit({ ...draft, openapi }),
					true,
					samples.fields,
					connections,
				)
			case "run":
				return workflowChildFields(
					h,
					`${field}-child`,
					parent,
					draft.child ?? emptyChildDraft,
					busy,
					(child) => edit({ ...draft, child }),
				)
			default:
				return workflowResourceFields(
					h,
					`${field}-resource`,
					eachResourceDraft(draft, draft.action),
					busy,
					(resource) => edit({ ...draft, resource }),
					samples.fields,
				)
		}
	}
	return [
		Field(
			h,
			{
				id: `${field}-items`,
				label: "Items list",
				description:
					"Reference a list in the trigger or an earlier step’s result, such as {{trigger.body.items}}.",
				...(validItems ? {} : { error: "Enter a single list reference." }),
			},
			(attrs) => [
				Input(h, { invalid: !validItems, style: ui.code })
					.attrs({
						...attrs,
						maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH),
						spellcheck: "false",
					})
					.value(draft.items)
					.disabled(busy)
					.on("input", ({ value }) => edit({ ...draft, items: value })),
			],
		),
		samples.lists.length === 0
			? null
			: Field(h, { id: `${field}-list-sample`, label: "Use a sample list" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(validItems ? items.slice(2, -2).trim() : "")
						.disabled(busy)
						.on("change", ({ value }) =>
							value === "" ? undefined : edit({ ...draft, items: `{{${value}}}` }),
						)
						.children(
							h.option.attr("value", "").children("Select a list"),
							samples.lists.map((path) => h.option.key(path).attr("value", path).children(path)),
						),
				]),
		h.div
			.attrs(sx(styles.limits))
			.children(
				integer(
					"limit",
					"Item limit",
					MAX_AUTOMATION_EACH_ITEMS,
					`Defaults to ${MAX_AUTOMATION_EACH_ITEMS}. Larger lists follow the error route.`,
				),
				integer(
					"concurrency",
					"Concurrent actions",
					draft.action === "sessions" || draft.action === "run"
						? 1
						: MAX_AUTOMATION_EACH_CONCURRENCY,
					draft.action === "sessions"
						? "Read Sessions in input order to advance their cursor."
						: draft.action === "run"
							? "Each child run finishes before the next one starts."
							: "Defaults to one. Results stay in input order.",
				),
			),
		Field(
			h,
			{
				id: `${field}-action`,
				label: "Action for each item",
				description: "Use {{trigger.item}} and {{trigger.index}} in action templates.",
			},
			(attrs) => [
				Select(h)
					.attrs(attrs)
					.value(draft.action)
					.disabled(busy)
					.on("change", ({ value }) => {
						const action = Kind.literals.find((kind) => kind === value)
						return action === undefined ? undefined : edit({ ...draft, action })
					})
					.children(
						Kind.literals.map((kind) =>
							h.option.key(kind).attr("value", kind).children(eachActionLabels[kind]),
						),
					),
			],
		),
		h.div
			.key(draft.action)
			.attrs(sx(styles.action))
			.children(...actionFields()),
	]
}
