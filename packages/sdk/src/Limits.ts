export const MAX_AUTOMATION_ID_LENGTH = 128
export const MAX_WORKSPACE_ID_LENGTH = 128
export const MAX_FILE_BYTES = 100 * 1024 * 1024
export const MIN_FILE_LIFETIME_SECONDS = 60 * 60
export const MAX_FILE_LIFETIME_SECONDS = 365 * 24 * 60 * 60
export const MAX_MULTIPART_FILE_BYTES = 16 * 1024 * 1024
export const MAX_PART_UPLOAD_FILE_BYTES = 500 * 1024 * 1024
export const FILE_PART_BYTES = 8 * 1024 * 1024
export const FILE_UPLOAD_WINDOW_SECONDS = 24 * 60 * 60
export const MAX_FILE_NAME_LENGTH = 255
export const MAX_CHANNEL_MESSAGE_FILES = 4
export const CHANNEL_FILE_LINK_SECONDS = 24 * 60 * 60
export const MAX_ARTIFACT_NAME_LENGTH = 256
export const MAX_ARTIFACT_FILES = 1000
export const MAX_ARTIFACT_FILE_BYTES = 100 * 1024 * 1024
export const MAX_ARTIFACT_TOTAL_BYTES = 1024 * 1024 * 1024
export const MAX_INLINE_FILE_BYTES = 1024 * 1024
export const MAX_INLINE_TOTAL_BYTES = 4 * 1024 * 1024
export const MAX_ARTIFACT_PATH_LENGTH = 512
export const MAX_ARTIFACT_CONTENT_TYPE_LENGTH = 128
export const MAX_TITLE_LENGTH = 1024
export const MAX_AGENT_SYSTEM_LENGTH = 100_000
export const MAX_DENY_MESSAGE_LENGTH = 4096
/** The longest one-line summary an approval request carries, in characters. */
export const MAX_APPROVAL_SUMMARY_LENGTH = 200
export const MAX_SESSION_VAULTS = 20
export const MAX_MACHINE_CREDENTIALS = 16
export const MAX_SESSION_INITIAL_MESSAGES_BYTES = 1024 * 1024
export const MAX_MESSAGE_TEXT_LENGTH = 16_384
export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const
export const MAX_MESSAGE_IMAGES = 8
export const MAX_TOOL_CALLS_PER_TURN = 500
export const MAX_TOOL_INPUT_JSON_LENGTH = 16_384
export const MAX_SESSION_BODY_BYTES = 2 * 1024 * 1024
/** The most messages one history import call writes. */
export const MAX_IMPORTED_MESSAGES_PER_CALL = 1000
export const MAX_SESSION_EVENTS_PER_BATCH = 8
/** How many messages may wait behind a session's running turn. */
export const MAX_PENDING_USER_MESSAGES = 32
/** How long a message waits in its workspace's admission queue before it is dropped. */
export const ADMISSION_WAIT_MS = 60 * 60 * 1000
/** How many messages a session may hold scheduled for later. */
export const MAX_SCHEDULED_USER_MESSAGES = 32
/** How far ahead a message may be scheduled: 30 days. */
export const MAX_MESSAGE_SCHEDULE_AHEAD_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_QUERY_INTEGER = 999_999_999_999_999
export const MAX_OUTPUT_HISTORY_PAGE_SIZE = 10
export const MAX_SESSION_RUN_PAGE_SIZE = 100
export const MAX_SESSION_RUN_TOOL_CALLS = 100

/** The longest time one activity listing covers. */
export const MAX_ACTIVITY_DAYS = 31

/** How much of a tool call's input an activity listing shows. */
export const MAX_ACTIVITY_INPUT_LENGTH = 2000
export const MAX_WORKSPACE_FILE_CONTENT_BYTES = 1024 * 1024
export const MAX_SESSION_RUN_DIFF_FILES = 1000
export const MAX_SESSION_RUN_PATCH_BYTES = 1024 * 1024
export const MAX_OUTPUT_SCHEMA_LENGTH = 16_384
export const MAX_OUTPUT_SCHEMA_RETRIES = 5
/** The most cases one version of an eval set holds. */
export const MAX_EVAL_CASES = 100
/** The most graders an eval set grades each case with. */
export const MAX_EVAL_GRADERS = 5
/** The most bytes of JSON one version of an eval set's cases and graders take. */
export const MAX_EVAL_SET_BYTES = 1024 * 1024
export const MAX_EVAL_SET_PAGE_SIZE = 100
export const MAX_MODEL_USAGE_PAGE_SIZE = 100
export const DEFAULT_MODEL_USAGE_PAGE_SIZE = 10
export const MAX_EVENTS_BODY_BYTES = 784 * 1024

export const MAX_WORK_BODY_BYTES = 16 * 1024 * 1024
/** Request-rate ceilings, in requests per minute, a workspace can select. */
export const WORKSPACE_REQUESTS_PER_MINUTE = [3000, 15_000, 60_000] as const
/** One of the request-rate ceilings a workspace can select. */
export type WorkspaceRequestsPerMinute = (typeof WORKSPACE_REQUESTS_PER_MINUTE)[number]
export const DEFAULT_WORKSPACE_REQUESTS_PER_MINUTE: WorkspaceRequestsPerMinute = 3000
export const MAX_WORKSPACE_RUNNING_SESSIONS = 10_000
export const DEFAULT_WORKSPACE_MAX_RUNNING_SESSIONS = 100
/** The most settled turns a workspace can keep inline before older ones move to the archive. */
export const MAX_EVENT_ARCHIVE_AFTER_TURNS = 100_000
/** The most trace exporters a workspace can have. */
export const MAX_TRACE_EXPORTERS = 20
export const MAX_CUSTOM_TOOL_RESULT_LENGTH = 16_384
/** The longest resolution note a failure issue keeps. */
export const MAX_ISSUE_NOTE_LENGTH = 2000
