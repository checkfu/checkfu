# Follow queued prompts with local tools

When a Session is busy, the TypeScript SDK’s `runWithLocalTools` waits for the turn assigned to the prompt. It skips earlier replies and answers only outstanding tool calls on that turn. Prompts queued together can share a turn.

Config changes: none
