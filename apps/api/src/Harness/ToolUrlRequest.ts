import type { CredentialRequest } from "@checkfu/domain/Mcp"
import { toolUseEventId } from "@checkfu/domain/Session"
import { matchesBinding } from "@checkfu/sdk/CredentialTarget"
import type { ToolUrlCall } from "../Connection/ToolUrlCall.ts"

/** A call of a custom tool with a url, before the session object adds its callback token. */
export type ToolUrlRequest = Omit<ToolUrlCall, "body"> & {
	readonly payload: {
		readonly type: "agent.custom_tool_use"
		readonly id: string
		readonly name: string
		readonly input: unknown
		readonly session_id: string
		readonly agent_id: string
	}
}

/** The custom tools of a turn that have a url, and who calls them. */
export interface ToolUrls {
	readonly urls: ReadonlyMap<string, string>
	readonly workspace_id: string
	readonly agent_id: string
	readonly vault_ids: ReadonlyArray<string>
}

/** What the session object sends for one call of a custom tool with a url, or why it sends nothing. */
export const toolUrlRequest = (input: {
	readonly session_id: string
	readonly context: ToolUrls
	readonly call: {
		readonly tool_use_id: string
		readonly name: string
		readonly input: unknown
	}
	readonly url: string
	readonly vaults: ReadonlyArray<CredentialRequest["vaults"][number]>
	readonly idempotency_key: string
}): ToolUrlRequest | { readonly refused: string } => {
	const { session_id, context, call, url } = input
	const matches = input.vaults.flatMap((vault) =>
		(vault.scoped ?? [])
			.filter((scope) => matchesBinding(scope, url))
			.map((scope) => ({ vault_id: vault.id, credential_id: scope.credential_id })),
	)
	if (new Set(matches.map((match) => match.credential_id)).size > 1) {
		return {
			refused: `More than one credential in the session's vaults covers ${url}, so the call was not sent. Narrow their targets so that one covers the tool's url.`,
		}
	}
	const [match] = matches
	return {
		url,
		vault_id: match?.vault_id ?? null,
		credential_id: match?.credential_id ?? null,
		payload: {
			type: "agent.custom_tool_use",
			id: toolUseEventId(session_id, call.tool_use_id),
			name: call.name,
			input: call.input,
			session_id,
			agent_id: context.agent_id,
		},
		idempotency_key: input.idempotency_key,
		caller: {
			audience: url,
			workspace_id: context.workspace_id,
			agent_id: context.agent_id,
			session_id,
			tool_use_id: call.tool_use_id,
		},
	}
}
