export const MAX_MODEL_OUTPUT_TOKENS = 32_000
export const MAX_MESSAGE_TEXT_LENGTH = 16_384
export const MAX_TOOL_CALLS_PER_TURN = 500
export const MAX_TOOL_INPUT_JSON_LENGTH = 16_384
export const MAX_TOOL_RESULT_TEXT_LENGTH = 16_384
export const MAX_QUERY_INTEGER = 999_999_999_999_999
/** The most text one tool result shows the model, in UTF-8 bytes and in lines. */
export const MODEL_TEXT_LIMITS = { maxBytes: 50 * 1024, maxLines: 2000 } as const
