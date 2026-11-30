import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import type { Style } from "@checkfu/ui/sx"
import type { JsonSessionEvent, SessionMessagePreview } from "@checkfu/sdk/client"
import type * as React from "react"
import { toolCallsOf } from "../tool-calls.ts"
import type { ToolCalls } from "../tool-calls.ts"
import { ToolCallRow } from "./tool-call.tsx"
import type { SendAnswer } from "./tool-call.tsx"
import { toolElapsedOf } from "../session-timing.ts"

const styles = stylex.create({
	body: {
		fontSize: font.sm,
		lineHeight: 1.625,
		whiteSpace: "pre-wrap",
	},
	panel: {
		borderRadius: radius.lg,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		paddingInline: space.xl,
		paddingBlock: space.lg,
	},
	description: {
		marginTop: space.md,
		display: "block",
		fontSize: font.control,
		color: color.mutedText,
	},
	list: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.page,
		overflowWrap: "anywhere",
	},
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.xs,
	},
})

const text = (content: ReadonlyArray<{ readonly text: string }>, separator = ""): string =>
	content.map((block) => block.text).join(separator)

function Bubble({
	from,
	children,
	xstyle,
}: {
	readonly from: string
	readonly children: React.ReactNode
	readonly xstyle?: Style
}): React.JSX.Element {
	return (
		<div {...stylex.props(styles.stack, xstyle)}>
			<p {...stylex.props(ui.eyebrow)}>{from}</p>
			<div {...stylex.props(styles.body)}>{children}</div>
		</div>
	)
}

const entryOf = (
	event: JsonSessionEvent,
	calls: ToolCalls,
	send: SendAnswer | undefined,
	elapsed: ReadonlyMap<string, number>,
): React.JSX.Element | null => {
	switch (event.type) {
		case "system.message":
			return <p {...stylex.props(ui.controlHint)}>{text(event.content)}</p>
		case "user.message":
			return (
				<Bubble from="You" xstyle={styles.panel}>
					{text(event.content, "\n")}
				</Bubble>
			)
		case "agent.message":
			return (
				<Bubble from="Agent">
					{text(event.content)}
					{event.truncated === true ? (
						<span {...stylex.props(styles.description)}>This reply is incomplete.</span>
					) : null}
				</Bubble>
			)
		case "agent.thinking":
			return <p {...stylex.props(ui.controlHint)}>Thinking</p>
		case "user.interrupt":
			return <p {...stylex.props(ui.controlHint)}>You interrupted the turn.</p>
		case "session.error":
			return (
				<p {...stylex.props(ui.controlError)}>
					{event.error.type}: {event.error.message}
				</p>
			)
		case "session.status_idle":
			return event.stop_reason.type === "end_turn" ||
				event.stop_reason.type === "requires_action" ? null : (
				<p {...stylex.props(ui.controlHint)}>
					Turn ended: {event.stop_reason.type.replaceAll("_", " ")}
				</p>
			)
		case "session.status_terminated":
			return <p {...stylex.props(ui.controlHint)}>Session terminated.</p>
		case "agent.tool_use":
		case "agent.mcp_tool_use":
		case "agent.custom_tool_use": {
			const call = calls.calls.get(event.tool_use_id)
			return call === undefined ? null : (
				<ToolCallRow call={call} send={send} elapsedMs={elapsed.get(event.tool_use_id)} />
			)
		}
		default:
			return null
	}
}

export function Transcript({
	events,
	preview,
	calls = toolCallsOf(events),
	send,
}: {
	readonly events: ReadonlyArray<JsonSessionEvent>
	readonly calls?: ToolCalls | undefined
	readonly send?: SendAnswer | undefined
	readonly preview?: SessionMessagePreview | undefined
}): React.JSX.Element {
	const previewText =
		preview === undefined
			? ""
			: Object.values(preview.content)
					.map((block) => block?.text ?? "")
					.join("")
	const elapsed = toolElapsedOf(events)
	const rows = events.flatMap((event) => {
		const entry = entryOf(event, calls, send, elapsed)
		return entry === null ? [] : [<li key={event.seq}>{entry}</li>]
	})
	return (
		<ol {...stylex.props(styles.list)}>
			{rows.length === 0 ? <li {...stylex.props(ui.hint)}>No messages yet.</li> : rows}
			{preview === undefined || previewText === "" ? null : (
				<li key={preview.id}>
					<Bubble from="Agent">{previewText}</Bubble>
				</li>
			)}
		</ol>
	)
}
