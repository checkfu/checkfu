export const ERROR_CODES = {
	sessionAwaitingAction: "session_awaiting_action",
	idempotencyKeyReused: "idempotency_key_reused",
	agentModelUnavailable: "agent_model_unavailable",
	credentialUrlTaken: "credential_url_taken",
	mcpServerBlocked: "mcp_server_blocked",
	mcpServerCredentialInvalid: "mcp_server_credential_invalid",
	mcpServerCredentialsAmbiguous: "mcp_server_credentials_ambiguous",
	machineCredentialInvalid: "machine_credential_invalid",
	interactionAlreadyResolved: "interaction_already_resolved",
} as const

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]
