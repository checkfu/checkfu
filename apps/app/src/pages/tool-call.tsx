import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Chip } from "@checkfu/ui/chip"
import type { Tone } from "@checkfu/ui/chip"
import { Input, Textarea } from "@checkfu/ui/input"
import { useRef, useState } from "react"
import type * as React from "react"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { ApiError, errorMessage } from "../api.ts"
import { TOOL_REJECTIONS, allowEvent, customResultEvent, denyEvent } from "../tool-calls.ts"
import type { AnswerEvent, ToolCall, ToolCallStatus } from "../tool-calls.ts"
import { useAction, useSubmissionKey } from "../use-action.ts"

const styles = stylex.create({
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.xs,
	},
	preview: {
		maxHeight: "20rem",
		overflow: "auto",
		borderRadius: radius.md,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		paddingInline: space.lg,
		paddingBlock: space.md,
		fontFamily: font.mono,
		fontSize: font.control,
		whiteSpace: "pre-wrap",
	},
	answerForm: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
	row: {
		display: "flex",
		gap: space.md,
	},
	answerOption: {
		display: "flex",
		alignItems: "center",
		gap: space.md,
		fontSize: font.control,
	},
	details: {
		borderRadius: radius.md,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		paddingInline: space.lg,
		paddingBlock: space.md,
		fontSize: font.control,
		paddingBottom: { default: null, ":open": space.lg },
	},
	summary: {
		display: "flex",
		cursor: "pointer",
		alignItems: "center",
		gap: space.md,
	},
	chip: {
		marginLeft: "auto",
	},
	callDetails: {
		marginTop: space.lg,
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
	},
})

export type SendAnswer = (event: AnswerEvent, idempotencyKey: string) => Promise<void>

export const WAITING_REFUSES_MESSAGES =
	"The agent is waiting for answers to its tool calls. Answer them first, then send your message."

export const sendFailure = (error: unknown): Error =>
	error instanceof ApiError && error.code === ERROR_CODES.sessionAwaitingAction
		? new Error(WAITING_REFUSES_MESSAGES)
		: error instanceof Error
			? error
			: new Error(errorMessage(error))

export const NOT_WAITING =
	"This call is no longer waiting: it was already answered, or the turn ended."

export const answerFailure = (error: unknown): Error =>
	error instanceof ApiError && error.status === 409
		? new Error(NOT_WAITING)
		: error instanceof Error
			? error
			: new Error(errorMessage(error))

const MAX_RESULT_LENGTH = 16_384

const STATUS: Record<ToolCallStatus, { readonly label: string; readonly tone: Tone }> = {
	running: { label: "Running", tone: "blue" },
	waiting: { label: "Waiting on you", tone: "yellow" },
	done: { label: "Done", tone: "gray" },
	error: { label: "Failed", tone: "red" },
	rejected: { label: "Not run", tone: "gray" },
	denied: { label: "Denied", tone: "red" },
	cancelled: { label: "Cancelled", tone: "gray" },
}

const SHORTENED = "Shortened in the log."

const code = (call: ToolCall): string | undefined =>
	call.name === "codemode" && typeof call.input["code"] === "string"
		? call.input["code"]
		: undefined

function Block({
	label,
	children,
	note,
}: {
	readonly label: string
	readonly children: string
	readonly note?: string | undefined
}): React.JSX.Element {
	return (
		<div {...stylex.props(styles.stack)}>
			<p {...stylex.props(ui.eyebrow)}>{label}</p>
			<pre {...stylex.props(styles.preview)}>{children}</pre>
			{note === undefined ? null : <p {...stylex.props(ui.controlHint)}>{note}</p>}
		</div>
	)
}

function useToolAnswer(send: SendAnswer) {
	const [answered, setAnswered] = useState(false)
	const submitted = useRef(false)
	const key = useSubmissionKey()
	const answer = useAction(async (event: AnswerEvent) => {
		try {
			await send(event, key.keyFor(event))
		} catch (error) {
			if (error instanceof ApiError && error.status === 409) {
				setAnswered(true)
			} else {
				submitted.current = false
			}
			throw answerFailure(error)
		}
		key.settle()
		setAnswered(true)
	})
	return {
		disabled: answer.pending || answered,
		error: answer.error,
		run: (event: AnswerEvent) => {
			if (submitted.current) {
				return
			}
			submitted.current = true
			answer.run(event)
		},
	}
}

function Approval({
	call,
	send,
}: {
	readonly call: ToolCall
	readonly send: SendAnswer
}): React.JSX.Element {
	const [reason, setReason] = useState("")
	const answer = useToolAnswer(send)
	return (
		<div {...stylex.props(styles.answerForm)}>
			<p {...stylex.props(ui.body)}>The agent wants to run this call. It waits until you answer.</p>
			<Input
				aria-label="Reason for denying (optional)"
				placeholder="Reason for denying (optional; the agent reads it)"
				value={reason}
				onChange={(event) => setReason(event.target.value)}
			/>
			<div {...stylex.props(styles.row)}>
				<Button
					size="sm"
					disabled={answer.disabled}
					onClick={() => answer.run(allowEvent(call.id))}
				>
					Allow
				</Button>
				<Button
					size="sm"
					variant="destructive"
					disabled={answer.disabled}
					onClick={() => answer.run(denyEvent(call.id, reason))}
				>
					Deny
				</Button>
			</div>
			{answer.error === undefined ? null : <Callout tone="error">{answer.error}</Callout>}
		</div>
	)
}

function ClientResult({
	call,
	send,
}: {
	readonly call: ToolCall
	readonly send: SendAnswer
}): React.JSX.Element {
	const [result, setResult] = useState("")
	const [failed, setFailed] = useState(false)
	const answer = useToolAnswer(send)
	const tooLong = result.length > MAX_RESULT_LENGTH
	return (
		<form
			{...stylex.props(styles.answerForm)}
			onSubmit={(event) => {
				event.preventDefault()
				if (!answer.disabled && !tooLong) {
					answer.run(customResultEvent(call.id, result, failed))
				}
			}}
		>
			<p {...stylex.props(ui.body)}>
				Your application runs this tool. Send its result and the agent carries on.
			</p>
			<Textarea
				aria-label="Result"
				placeholder="What the tool returned"
				value={result}
				onChange={(event) => setResult(event.target.value)}
			/>
			<label {...stylex.props(styles.answerOption)}>
				<input
					type="checkbox"
					checked={failed}
					onChange={(event) => setFailed(event.target.checked)}
				/>
				The tool failed
			</label>
			{tooLong ? (
				<p {...stylex.props(ui.controlError)}>
					At most {MAX_RESULT_LENGTH.toLocaleString("en-US")} characters.
				</p>
			) : null}
			<Button type="submit" size="sm" disabled={answer.disabled || tooLong}>
				Send result
			</Button>
			{answer.error === undefined ? null : <Callout tone="error">{answer.error}</Callout>}
		</form>
	)
}

function Answered({ call }: { readonly call: ToolCall }): React.JSX.Element | null {
	switch (call.answer?.kind) {
		case "allow":
			return <p {...stylex.props(ui.controlHint)}>You allowed this call.</p>
		case "deny":
			return (
				<p {...stylex.props(ui.controlHint)}>
					You denied this call{call.answer.message === "" ? "." : `: ${call.answer.message}`}
				</p>
			)
		case "result":
			return (
				<Block
					label={
						call.answer.isError
							? "Your application reported a failure"
							: "Your application answered"
					}
				>
					{call.answer.text === "" ? "(empty)" : call.answer.text}
				</Block>
			)
		case undefined:
			return null
	}
}

export function ToolCallRow({
	call,
	send,
	elapsedMs,
}: {
	readonly call: ToolCall
	readonly send: SendAnswer | undefined
	readonly elapsedMs?: number | undefined
}): React.JSX.Element {
	const status = STATUS[call.status]
	const script = code(call)
	const waiting = call.status === "waiting"
	return (
		<details open={waiting} {...stylex.props(styles.details)}>
			<summary {...stylex.props(styles.summary)}>
				<span {...stylex.props(ui.code)}>{call.name}</span>
				{call.server === undefined ? null : (
					<span {...stylex.props(ui.muted)}>on {call.server}</span>
				)}
				{call.kind === "custom" ? (
					<span {...stylex.props(ui.muted)}>in your application</span>
				) : null}
				<Chip tone={status.tone} live={call.status === "running"} xstyle={styles.chip}>
					{status.label}
				</Chip>
			</summary>
			<div {...stylex.props(styles.callDetails)}>
				{elapsedMs === undefined ? null : (
					<p {...stylex.props(ui.controlHint)}>
						{call.kind === "custom"
							? "Elapsed, including application response"
							: call.askedFirst
								? "Elapsed, including approval"
								: "Recorded elapsed"}
						: {(elapsedMs / 1000).toLocaleString()} s
					</p>
				)}
				{script === undefined ? (
					<Block label="Input" note={call.inputTruncated ? SHORTENED : undefined}>
						{JSON.stringify(call.input, null, 2)}
					</Block>
				) : (
					<Block label="Script" note={call.inputTruncated ? SHORTENED : undefined}>
						{script}
					</Block>
				)}
				{call.kind !== "custom" && call.askedFirst && call.answer === undefined && !waiting ? (
					<p {...stylex.props(ui.controlHint)}>This call needed approval.</p>
				) : null}
				{call.status === "cancelled" ? (
					<p {...stylex.props(ui.controlHint)}>The turn ended before this call finished.</p>
				) : null}
				{call.outcome?.rejected === undefined ? null : (
					<p {...stylex.props(ui.controlHint)}>
						This call did not run: {TOOL_REJECTIONS[call.outcome.rejected]}.
					</p>
				)}
				{waiting && send !== undefined ? (
					call.kind === "custom" ? (
						<ClientResult key={call.id} call={call} send={send} />
					) : (
						<Approval key={call.id} call={call} send={send} />
					)
				) : (
					<Answered call={call} />
				)}
				{call.outcome === undefined ? null : (
					<Block
						label={
							call.outcome.rejected !== undefined
								? "What the agent was told"
								: call.outcome.isError
									? "Error"
									: "Result"
						}
						note={call.outcome.truncated ? SHORTENED : undefined}
					>
						{call.outcome.text === "" ? "(empty)" : call.outcome.text}
					</Block>
				)}
			</div>
		</details>
	)
}
