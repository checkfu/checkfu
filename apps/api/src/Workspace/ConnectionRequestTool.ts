import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { WorkspaceToolResult } from "./WorkspaceTools.ts"

export const ConnectionRequestArguments = Schema.Struct({
	service: Schema.String.check(
		Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
		Schema.isMaxLength(96),
	),
})

const decodeArguments = Schema.decodeUnknownOption(ConnectionRequestArguments)

export const ConnectionLink = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true), url: Schema.String, minutes: Schema.Int }),
	Schema.Struct({ ok: Schema.Literal(false), message: Schema.String }),
])
export type ConnectionLink = typeof ConnectionLink.Type

export const ConnectionRequestCalls = {
	sessionConnectionRequest: {
		args: Schema.Tuple([
			Schema.String,
			Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			Schema.String,
		]),
		result: ConnectionLink,
	},
}

export const requestConnection = async (
	args: unknown,
	request: (service: string) => Promise<ConnectionLink>,
): Promise<WorkspaceToolResult> => {
	const decoded = Option.getOrUndefined(decodeArguments(args))
	if (decoded === undefined) {
		return {
			content: [
				{
					type: "text",
					text: "request_connection needs service: the catalog ID of the service to connect.",
				},
			],
			isError: true,
		}
	}
	const link = await request(decoded.service)
	return link.ok
		? {
				content: [
					{
						type: "text",
						text: `Give the person this link as written, in your reply to this conversation and nowhere else: ${link.url}\nIt connects their ${decoded.service} account and works for ${link.minutes} minutes. Their next message can use the account.`,
					},
				],
				isError: false,
			}
		: { content: [{ type: "text", text: link.message }], isError: true }
}
