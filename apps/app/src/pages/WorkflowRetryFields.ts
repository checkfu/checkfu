import { AutomationToolNode } from "@checkfu/sdk/Schemas"
import type { AutomationActionRetry } from "@checkfu/sdk/Schemas"
import { Field, Select } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"

export const ToolRetryFields = {
	idempotent: AutomationToolNode.fields.idempotent,
	retry: AutomationToolNode.fields.retry,
}
type ToolRetry = Pick<typeof AutomationToolNode.Encoded, "idempotent" | "retry">

export const workflowRetrySettings = ({ idempotent, retry }: ToolRetry): ToolRetry => ({
	...(idempotent === undefined ? {} : { idempotent }),
	...(idempotent !== true || retry === undefined ? {} : { retry }),
})

export const workflowRetryFields = <M>(
	h: Html.H<M>,
	field: string,
	retry: AutomationActionRetry | undefined,
	busy: boolean,
	update: (retry: AutomationActionRetry | undefined) => M,
) => [
	Field(
		h,
		{
			id: `${field}-attempts`,
			label: "Maximum attempts",
			description: "Retry transient failures.",
		},
		(attrs) => [
			Select(h)
				.attrs(attrs)
				.value(String(retry?.max_attempts ?? 1))
				.disabled(busy)
				.on("change", ({ value }) =>
					update(
						value === "1"
							? undefined
							: {
									max_attempts: Number(value),
									backoff_seconds: retry?.backoff_seconds ?? 1,
								},
					),
				)
				.children(
					h.option.attr("value", "1").children("1 (no retries)"),
					h.option.attr("value", "2").children("2"),
					h.option.attr("value", "3").children("3"),
				),
		],
	),
	retry === undefined
		? null
		: Field(h, { id: `${field}-backoff`, label: "Retry delay (seconds)" }, (attrs) => [
				Select(h)
					.attrs(attrs)
					.value(String(retry.backoff_seconds))
					.disabled(busy)
					.on("change", ({ value }) => update({ ...retry, backoff_seconds: Number(value) }))
					.children(
						Array.from({ length: 30 }, (_, index) => {
							const seconds = String(index + 1)
							return h.option.key(seconds).attr("value", seconds).children(seconds)
						}),
					),
			]),
]

export const workflowToolRetryFields = <M, Draft extends ToolRetry>(
	h: Html.H<M>,
	field: string,
	draft: Draft,
	busy: boolean,
	update: (value: Draft, settings: ToolRetry) => M,
) => [
	Field(h, { id: `${field}-repeatable`, label: "Repeat after interruption" }, (attrs) => [
		Select(h)
			.attrs(attrs)
			.value(draft.idempotent === true ? "yes" : "no")
			.disabled(busy)
			.on("change", ({ value }) => update(draft, value === "yes" ? { idempotent: true } : {}))
			.children(
				h.option.attr("value", "no").children("Protect the write"),
				h.option.attr("value", "yes").children("Safe to repeat"),
			),
	]),
	...(draft.idempotent === true
		? workflowRetryFields(h, field, draft.retry, busy, (retry) =>
				update(draft, retry === undefined ? { idempotent: true } : { idempotent: true, retry }),
			)
		: []),
]
