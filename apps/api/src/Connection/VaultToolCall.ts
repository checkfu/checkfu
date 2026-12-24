import * as Cloudflare from "@alchemy.run/cloudflare"
import { MAX_TOOL_LIST_BYTES, McpCallOutcome, McpListOutcome, declineInput } from "@checkfu/pi/mcp"
import type { McpContinuation, McpToolDescriptor } from "@checkfu/pi/mcp"
import { MAX_AUTOMATION_DECISION_INPUT_BYTES } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { harnessCall } from "../HarnessCall.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import type { SessionHostShape } from "../Harness/SessionHost.ts"
import type { WorkspaceCredential } from "./WorkspaceCredentials.ts"

const decodeCall = Schema.decodeUnknownOption(McpCallOutcome)
const decodeList = Schema.decodeUnknownOption(McpListOutcome)

/** Whether a tool call's arguments fit the 64 KiB a call without a session may send. */
export const toolInputFits = (args: Schema.JsonObject): boolean =>
	new TextEncoder().encode(JSON.stringify(args)).length <= MAX_AUTOMATION_DECISION_INPUT_BYTES

/**
 * Calls one MCP tool for a caller nobody can ask, so a server's request for input is declined. Undefined when
 * whether the tool ran is not known.
 */
export const callMcpTool = (harness: Pick<SessionHostShape, "mcpCall">) =>
	Effect.fnUntraced(function* (
		credential: WorkspaceCredential,
		url: string,
		callId: string,
		tool: McpToolDescriptor,
		args: Schema.JsonObject,
	) {
		const call = (continuation?: McpContinuation) =>
			harnessCall(
				harness.mcpCall(
					credential.vault_id,
					credential.credential_id,
					callId,
					url,
					tool,
					args,
					callId,
					undefined,
					undefined,
					undefined,
					continuation,
				),
			).pipe(
				Effect.map((response) => Option.getOrUndefined(decodeCall(response))),
				Effect.orElseSucceed(() => undefined),
			)
		const first = yield* call()
		return first?.ok === false && first.kind === "input_required"
			? yield* call(declineInput(first))
			: first
	})

interface VaultToolRequest extends WorkspaceCredential {
	readonly url: string
	readonly callId: string
	readonly name: string
	readonly arguments: Schema.JsonObject
	readonly allowWrites: boolean
}

type VaultToolAnswer =
	/** The tool may be called. Its outcome is undefined when whether it ran is not known. */
	| { readonly type: "ready"; readonly call: Effect.Effect<McpCallOutcome | undefined> }
	| { readonly type: "unlisted"; readonly message: string }
	| { readonly type: "missing" }
	| { readonly type: "writes" }

export const makeVaultToolCaller = (harness: Pick<SessionHostShape, "mcpList" | "mcpCall">) => {
	const callTool = callMcpTool(harness)
	return Effect.fn("VaultToolCaller.call")(function* (
		request: VaultToolRequest,
	): Effect.fn.Return<VaultToolAnswer> {
		const listed = yield* harnessCall(
			harness.mcpList(
				request.vault_id,
				request.credential_id,
				request.callId,
				request.url,
				MAX_TOOL_LIST_BYTES,
				`${request.callId}/list`,
			),
		).pipe(
			Effect.map((response) => Option.getOrUndefined(decodeList(response))),
			Effect.orElseSucceed(() => undefined),
		)
		if (listed?.ok !== true) {
			return {
				type: "unlisted",
				message: listed?.message ?? "The MCP server's tools could not be read.",
			}
		}
		const tool = listed.tools?.find(({ name }) => name === request.name)
		if (tool === undefined) {
			return { type: "missing" }
		}
		if (tool.annotations?.readOnlyHint !== true && !request.allowWrites) {
			return { type: "writes" }
		}
		return {
			type: "ready",
			call: callTool(request, request.url, request.callId, tool, request.arguments),
		}
	})
}

/** Calls a tool of a connected server from a vault route; null where the session host is not bound. */
export const VaultToolCaller = Context.Reference<ReturnType<typeof makeVaultToolCaller> | null>(
	"@checkfu/api/VaultToolCaller",
	{ defaultValue: () => null },
)

export const VaultToolCallerLive = Layer.effect(
	VaultToolCaller,
	Effect.map(Cloudflare.Workers.bindWorker(SessionHostWorker), makeVaultToolCaller),
)
