export const ERROR_CODES = {
	sessionAwaitingAction: "session_awaiting_action",
	idempotencyKeyReused: "idempotency_key_reused",
	agentModelUnavailable: "agent_model_unavailable",
	automationReferenceUnavailable: "automation_reference_unavailable",
	automationMemoryStoreArchived: "automation_memory_store_archived",
	automationScheduleUnusable: "automation_schedule_unusable",
	automationGraphUnusable: "automation_graph_unusable",
	decisionModelUnavailable: "decision_model_unavailable",
	automationCapacityReached: "automation_capacity_reached",
	automationDependencyInUse: "automation_dependency_in_use",
	credentialUrlTaken: "credential_url_taken",
	mcpServerBlocked: "mcp_server_blocked",
	mcpServerCredentialInvalid: "mcp_server_credential_invalid",
	mcpServerCredentialsAmbiguous: "mcp_server_credentials_ambiguous",
	machineCredentialInvalid: "machine_credential_invalid",
	workspacePaused: "workspace_paused",
	workspaceRateLimited: "workspace_rate_limited",
	workspaceConcurrencyLimited: "workspace_concurrency_limited",
} as const

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]
