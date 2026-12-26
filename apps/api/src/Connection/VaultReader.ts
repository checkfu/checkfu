import * as Context from "effect/Context"

/** Whether the caller may read vaults. Only an API key or a Dashboard sign-in can; a session's own token, a chat and an automation keep the default. */
export const CallerReadsVaults = Context.Reference<boolean>("@checkfu/api/CallerReadsVaults", {
	defaultValue: () => false,
})
