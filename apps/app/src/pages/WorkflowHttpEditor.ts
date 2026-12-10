import { isReservedWorkflowHttpHeader } from "@checkfu/domain/Automation/Graph"
import {
	AutomationHttpMethod,
	AutomationHttpNode,
	MAX_AUTOMATION_TEMPLATE_LENGTH,
} from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { font, space } from "@checkfu/ui/tokens.stylex"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { WorkflowCredentialPicker } from "./WorkflowCredentialPicker.ts"
import { workflowRetryFields } from "./WorkflowRetryFields.ts"
import { workflowSampleArgument } from "./WorkflowSampleArgument.ts"
import type { WorkflowSampleField } from "./WorkflowSampleArgument.ts"

type HttpNode = typeof AutomationHttpNode.Encoded
const readHeaders = Schema.is(AutomationHttpNode.fields.headers)
export const HttpUrlInput = Html.ref("WorkflowHttpEditor.url", "input")
export const HttpHeadersInput = Html.ref("WorkflowHttpEditor.headers", "textarea")

const styles = stylex.create({
	request: {
		display: "grid",
		gridTemplateColumns: "minmax(0, 1fr)",
		alignItems: "start",
		gap: space.sm,
		"@media (min-width: 48rem)": { gridTemplateColumns: "8rem minmax(0, 1fr)" },
	},
	code: { fontFamily: font.mono },
})

export function httpUrlProblem(value: string): string | undefined {
	const url = value.trim()
	if (url === "") {
		return "Enter a request URL."
	}
	const placeholder = /\{\{[^{}\r\n]+\}\}/gu
	const sample = url.replaceAll(placeholder, "field.example")
	return !/[{}]/u.test(sample) &&
		((url.startsWith("{{") && sample !== url) || parsePublicHttpsWebhookUrl(sample) !== null)
		? undefined
		: "Enter a public HTTPS URL or a template that resolves to one."
}

export function parseHttpHeaders(text: string) {
	const headers: Array<readonly [string, string]> = []
	const seen = new Set<string>()
	for (const line of text.split(/\r?\n/u)) {
		if (line.trim() === "") {
			continue
		}
		const separator = line.indexOf(":")
		if (separator < 1) {
			return { problem: "Enter each header as Name: value." }
		}
		const name = line.slice(0, separator).trim()
		if (isReservedWorkflowHttpHeader(name)) {
			return { problem: `Use a Vault credential for ${name}.` }
		}
		const normalized = name.toLowerCase()
		if (seen.has(normalized) || seen.size >= 32) {
			return { problem: "Enter up to 32 headers with distinct names." }
		}
		seen.add(normalized)
		headers.push([name, line.slice(separator + 1).trim()])
	}
	const parsed = Object.fromEntries(headers)
	return readHeaders(parsed)
		? { headers: parsed }
		: { problem: "Check the header names and value lengths." }
}

export const allowsHttpBody = (method: HttpNode["method"]) => method !== "GET" && method !== "HEAD"

export function workflowHttpFields<M>(
	h: Html.H<M>,
	id: string,
	node: HttpNode,
	headersDraft: string | undefined,
	busy: boolean,
	update: (node: HttpNode) => M,
	editHeaders: (value: string) => M,
	editMethod: (method: HttpNode["method"]) => M,
	samples: ReadonlyArray<WorkflowSampleField>,
) {
	const field = `workflow-${id}`
	const urlError = node.url.length === 0 ? undefined : httpUrlProblem(node.url)
	const headerError =
		headersDraft === undefined ? undefined : parseHttpHeaders(headersDraft).problem
	const urls = samples.filter(({ value }) => typeof value === "string")
	const updateBody = (body: string | undefined) => {
		const { body: _body, ...withoutBody } = node
		return update(body === undefined ? withoutBody : { ...node, body })
	}
	return [
		h.div.attrs(sx(styles.request)).children(
			Field(h, { id: `${field}-method`, label: "Method" }, (attrs) => [
				Select(h)
					.attrs(attrs)
					.value(node.method)
					.disabled(busy)
					.on("change", ({ value }) => {
						const method = AutomationHttpMethod.literals.find((method) => method === value)
						return method === undefined ? undefined : editMethod(method)
					})
					.children(
						AutomationHttpMethod.literals.map((method) =>
							h.option.key(method).attr("value", method).children(method),
						),
					),
			]),
			Field(
				h,
				{
					id: `${field}-url`,
					label: "Request URL",
					description:
						"Required. Use a public HTTPS URL. Templates can reference inputs such as {{trigger.body.order}}.",
					...(urlError === undefined ? {} : { error: urlError }),
				},
				(attrs) => [
					Input(h, { invalid: urlError !== undefined })
						.ref(HttpUrlInput.at(id))
						.attrs({
							...attrs,
							inputmode: "url",
							"aria-required": "true",
							spellcheck: "false",
							autocapitalize: "off",
							maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH),
						})
						.value(node.url)
						.disabled(busy)
						.on("input", ({ value }) => update({ ...node, url: value })),
				],
			),
		),
		urls.length > 0 &&
			workflowSampleArgument(h, {
				id: `${field}-url-sample`,
				label: "Use a sample field for the URL",
				current: node.url,
				samples: urls,
				busy,
				edit: (url) => update({ ...node, url: url ?? "" }),
			}),
		Field(
			h,
			{
				id: `${field}-headers`,
				label: "Headers",
				description:
					"One per line, such as Content-Type: application/json. Store authentication in a Vault.",
				...(headerError === undefined ? {} : { error: headerError }),
			},
			(attrs) => [
				Textarea(h, { invalid: headerError !== undefined, style: styles.code })
					.ref(HttpHeadersInput.at(id))
					.attrs({ ...attrs, rows: "3", spellcheck: "false", autocapitalize: "off" })
					.value(
						headersDraft ??
							Object.entries(node.headers ?? {})
								.map(([name, value]) => `${name}: ${value}`)
								.join("\n"),
					)
					.disabled(busy)
					.on("input", ({ value }) => editHeaders(value)),
			],
		),
		allowsHttpBody(node.method) &&
			Field(
				h,
				{
					id: `${field}-body`,
					label: "Request body",
					description: "Sent as entered after template values are filled in.",
				},
				(attrs) => [
					Textarea(h, { style: styles.code })
						.attrs({
							...attrs,
							rows: "4",
							spellcheck: "false",
							maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH),
						})
						.value(node.body ?? "")
						.disabled(busy)
						.on("input", ({ value }) => updateBody(value === "" ? undefined : value)),
				],
			),
		allowsHttpBody(node.method) &&
			samples.length > 0 &&
			workflowSampleArgument(h, {
				id: `${field}-body-sample`,
				label: "Use a sample field for the body",
				current: node.body,
				samples,
				busy,
				edit: updateBody,
			}),
		WorkflowCredentialPicker(h, {
			key: id,
			props: {
				field,
				url: node.url,
				busy,
				...(node.credential === undefined ? {} : { credential: node.credential }),
			},
			onEmit: {
				Changed: ({ credential }) => {
					const { credential: _credential, ...withoutCredential } = node
					return update(credential === null ? withoutCredential : { ...node, credential })
				},
			},
		}),
		...(allowsHttpBody(node.method)
			? []
			: workflowRetryFields(h, field, node.retry, busy, (retry) => {
					const { retry: _previous, ...other } = node
					return update(retry === undefined ? other : { ...other, retry })
				})),
	]
}
