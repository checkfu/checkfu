import type { WorkerLoader } from "@cloudflare/workers-types"
import { defineExtension } from "@earendil-works/pi-durable"
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable"
import { obj, str } from "@earendil-works/pi-schema"
import { piWorkspaceExtension } from "../Workspace/PiWorkspace.ts"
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

/** What the browser tools answer when the session's browser failed to open. */
export const BROWSER_NOT_OPENED =
	"The browser could not be started for this session. Tell the user the browser tools are not available right now."

const BROWSER_PROMPT = `You have a real web browser. Its tabs, cookies and sign-ins carry over between calls for as long as the browser lives. When a page needs something only a person can do (signing in, a second factor, a CAPTCHA), open that page first and then call ${BROWSER_HANDOFF_TOOL}. Never ask the user to type a password into the chat.`

const CDP_HANDOFF =
	"Human handoff is unavailable on a self-hosted CDP browser. Never ask for credentials in chat."

/** Run the browser call inside the runner's network boundary. */
export const cdpExtension = (
	enabled: ReadonlyArray<BrowserToolName>,
	run: Parameters<typeof piWorkspaceExtension>[2],
): Extension => {
	const workspace = piWorkspaceExtension(
		[
			{
				name: BROWSER_TOOL,
				description:
					"Open an HTTP or HTTPS URL in a fresh isolated browser context and evaluate a JavaScript expression on the loaded page. Return a JSON value. Use document.title to read the title. State does not persist between calls.",
				parameters: {
					type: "object",
					properties: { url: { type: "string" }, expression: { type: "string" } },
					required: ["url", "expression"],
					additionalProperties: false,
				},
			},
		],
		undefined,
		run,
	)
	return defineExtension({
		name: BROWSER_EXTENSION,
		sections: [{ key: "browser", render: () => CDP_HANDOFF }],
		tools: [
			...(enabled.includes(BROWSER_TOOL) ? (workspace.tools ?? []) : []),
			...(enabled.includes(BROWSER_HANDOFF_TOOL) ? [handoffTool(false, CDP_HANDOFF)] : []),
		],
	})
}

const unavailable = (name: string, description: string, message: string): ToolRegistration => ({
	name,
	description,
	parameters: obj({}, { open: true }),
	callers: ["model"],
	replay: "safe",
	execute: async () => ({ output: [{ type: "text", text: message }], isError: true }),
})

/** The handoff does nothing itself: the permission gate parks the call until a person answers. */
const handoffTool = (available: boolean, unavailableMessage: string): ToolRegistration => ({
	name: BROWSER_HANDOFF_TOOL,
	description:
		"Ask a person to take over the browser for a step only a person can do, such as entering a password, approving a second factor or solving a CAPTCHA. Leave the browser on the page where that step happens before calling. Your turn waits until the person reports back.",
	parameters: obj({
		instructions: str({
			description:
				"What the person should do in the browser and why, in one sentence. For example: Sign in to your bank so I can download last month's statement.",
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
							text: "The person reports the step is done. Check the page with the browser tool before going on.",
						},
					],
				}
			: { output: [{ type: "text", text: unavailableMessage }], isError: true },
})

/**
 * The browser tools a declared `browser_toolset` turns on. `tool` is the Cloudflare browser
 * tool, absent on a deployment without the bindings or when environment networking blocks all
 * browser hosts; the tools then report `unavailableMessage` instead of vanishing.
 */
export const browserExtension = (
	enabled: ReadonlyArray<BrowserToolName>,
	tool: ToolRegistration | undefined,
	unavailableMessage: string = NO_BROWSER,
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
				? handoffTool(tool !== undefined, unavailableMessage)
				: (tool ?? unavailable(BROWSER_TOOL, "Drive a web browser.", unavailableMessage)),
		),
	})
