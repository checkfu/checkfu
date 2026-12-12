import type { WorkerLoader } from "@cloudflare/workers-types"
import { defineExtension } from "@earendil-works/pi-durable"
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable"
import { obj, str } from "@earendil-works/pi-schema"
import type { BrowserBinding } from "agents/browser"
import { BROWSER_HANDOFF_TOOL, BROWSER_TOOL } from "../Protocol/BrowserTools.ts"
import type { BrowserToolName } from "../Protocol/BrowserTools.ts"

/** The name of the Pi extension that installs the browser tools. */
export const BROWSER_EXTENSION = "checkfu.browser"

/** The Cloudflare bindings a session's browser needs: Browser Run and a Worker Loader. */
export interface PiBrowserBindings {
	readonly browser: BrowserBinding
	readonly loader: WorkerLoader
}

const NO_BROWSER =
	"This deployment has no browser. Tell the user the browser tools are not available here."

const BROWSER_PROMPT = `You have a real web browser. Its tabs, cookies and sign-ins carry over between calls for as long as the browser lives. When a page needs something only a person can do (signing in, a second factor, a CAPTCHA), open that page first and then call ${BROWSER_HANDOFF_TOOL}. Never ask the user to type a password into the chat.`

const unavailable = (name: string, description: string): ToolRegistration => ({
	name,
	description,
	parameters: obj({}),
	callers: ["model"],
	replay: "safe",
	execute: async () => ({ output: [{ type: "text", text: NO_BROWSER }], isError: true }),
})

/** The handoff does nothing itself: the permission gate parks the call until a person answers. */
const handoffTool = (available: boolean): ToolRegistration => ({
	name: BROWSER_HANDOFF_TOOL,
	description:
		"Hand your browser to the user so they can do something you cannot: sign in, pass a second factor, or solve a CAPTCHA. Open the right page with the browser tool first. This pauses until the user says they are done.",
	parameters: obj({
		instructions: str({
			description:
				"One sentence telling the user what to do and why, for example: Sign in to Salesforce so I can see the accounts you own.",
		}),
	}),
	callers: ["model"],
	replay: "safe",
	execute: async () =>
		available
			? {
					output: [
						{
							type: "text",
							text: "The user says they are done. Look at the page with the browser tool to confirm before you continue.",
						},
					],
				}
			: { output: [{ type: "text", text: NO_BROWSER }], isError: true },
})

/**
 * The browser tools a declared `browser_toolset` turns on. `tool` is the Cloudflare browser
 * tool, absent on a deployment without the bindings; the tools then say so instead of vanishing.
 */
export const browserExtension = (
	enabled: ReadonlyArray<BrowserToolName>,
	tool: ToolRegistration | undefined,
): Extension =>
	defineExtension({
		name: BROWSER_EXTENSION,
		sections: [
			{
				key: "browser",
				render: ({ agent }) =>
					agent.tools.some(({ name }) => name === BROWSER_TOOL) ? BROWSER_PROMPT : undefined,
			},
		],
		tools: enabled.map((name) =>
			name === BROWSER_HANDOFF_TOOL
				? handoffTool(tool !== undefined)
				: (tool ?? unavailable(BROWSER_TOOL, "Drive a web browser.")),
		),
	})
