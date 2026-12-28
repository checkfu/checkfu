export const ERROR_CODES = {
	sessionAwaitingAction: "session_awaiting_action",
	sessionQueueFull: "session_queue_full",
	modelRetired: "model_retired",
	admissionTimeout: "admission_timeout",
	messageCancelled: "message_cancelled",
	idempotencyKeyReused: "idempotency_key_reused",
	agentNameTaken: "agent_name_taken",
	agentModelUnavailable: "agent_model_unavailable",
	automationReferenceUnavailable: "automation_reference_unavailable",
	automationMemoryStoreArchived: "automation_memory_store_archived",
	automationScheduleUnusable: "automation_schedule_unusable",
	automationGraphUnusable: "automation_graph_unusable",
	decisionModelUnavailable: "decision_model_unavailable",
	automationCapacityReached: "automation_capacity_reached",
	automationDependencyInUse: "automation_dependency_in_use",
	credentialUrlTaken: "credential_url_taken",
	credentialRefused: "credential_refused",
	mcpServerBlocked: "mcp_server_blocked",
	mcpServerCredentialInvalid: "mcp_server_credential_invalid",
	mcpServerCredentialsAmbiguous: "mcp_server_credentials_ambiguous",
	machineCredentialInvalid: "machine_credential_invalid",
	workspacePaused: "workspace_paused",
	workspaceRateLimited: "workspace_rate_limited",
	workspaceConcurrencyLimited: "workspace_concurrency_limited",
	routeNotFound: "route_not_found",
	resourceNotFound: "resource_not_found",
	resourceArchived: "resource_archived",
	workspacePathNotSaved: "workspace_path_not_saved",
	signalTokenMismatch: "signal_token_mismatch",
	apiKeyExpired: "api_key_expired",
} as const

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]

/** The code of an API error: one of {@link ErrorCode}, or one a newer server added. */
export type ApiErrorCode = ErrorCode | (string & Record<never, never>)

export const isApiErrorCode = (value: unknown): value is ApiErrorCode =>
	typeof value === "string" && /^[a-z][a-z0-9_]*$/u.test(value)

/** Mapping from handler-produced HTTP error status codes to API error type strings. */
export const HANDLER_ERROR_TYPES = {
	400: "invalid_request_error",
	404: "not_found_error",
	409: "conflict_error",
	429: "rate_limit_error",
	500: "internal_error",
	503: "service_unavailable",
} as const

/** Mapping from all API HTTP error status codes to API error type strings. */
export const ERROR_TYPES = {
	...HANDLER_ERROR_TYPES,
	406: "not_acceptable",
	401: "authentication_error",
	403: "permission_error",
	413: "payload_too_large",
	415: "unsupported_media_type",
} as const
