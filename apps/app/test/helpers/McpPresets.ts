/** The connector and sign-in pairs the browser journey sets up from the catalog. */
export const mcpPresets = [
	{ id: "github", auth: "bearer" },
	{ id: "linear", auth: "bearer" },
	{ id: "linear", auth: "oauth" },
	{ id: "notion", auth: "oauth" },
] as const
