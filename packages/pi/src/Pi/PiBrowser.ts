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

const NO_BROWSER = "No cloud browser is configured."

/** What the browser tools answer when the session's browser failed to open. */
export const BROWSER_NOT_OPENED = "The browser could not start. Tell the user."

const BROWSER_PROMPT = `Tabs and cookies persist. For sign-in or a challenge, open the page and call ${BROWSER_HANDOFF_TOOL}. Never ask for passwords in chat.`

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
					"Open a fresh public page. Evaluate a JavaScript expression like document.title and return JSON.",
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
	description: "Wait for a person to sign in or complete a challenge on the current page.",
	parameters: obj({
		instructions: str({
			description: "One sentence explaining the step and why it is needed.",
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
							text: "The person is done. Verify the page before continuing.",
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
