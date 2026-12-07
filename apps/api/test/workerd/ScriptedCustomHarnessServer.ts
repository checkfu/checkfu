import { CUSTOM_HARNESS_STREAM_TYPE, CustomHarnessRequest } from "@checkfu/sdk/CustomHarness"
import type { CustomHarnessResponse, CustomHarnessStreamFrame } from "@checkfu/sdk/CustomHarness"
import * as Schema from "effect/Schema"
import { once } from "node:events"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export const restartedApprovalPrompt = (harness: string) =>
	`Approve the ${harness} echo after restart.`
export const restartedApprovalTool = "mcp__restart__echo"
export const restartedApprovalCall = "toolu_restart_echo"

const TOKEN = "test-custom-harness-token"
const decode = Schema.decodeUnknownSync(CustomHarnessRequest)

const reply = (text: string): CustomHarnessResponse => ({
	version: 1,
	type: "reply",
	text,
})

export const startScriptedCustomHarnessServer = async (
	script?: (request: CustomHarnessRequest) =>
		| CustomHarnessResponse
		| {
				readonly frames: AsyncIterable<CustomHarnessStreamFrame>
		  }
		| undefined,
) => {
	const calls: Array<CustomHarnessRequest> = []
	const bodies = new Map<CustomHarnessRequest, number>()
	const aborted = new Set<CustomHarnessRequest>()
	const serve = async (request: IncomingMessage, response: ServerResponse) => {
		if (
			request.method !== "POST" ||
			request.url !== "/step" ||
			request.headers.authorization !== `Bearer ${TOKEN}`
		) {
			response.writeHead(401).end()
			return
		}
		try {
			request.setEncoding("utf8")
			let body = ""
			for await (const chunk of request) {
				if (typeof chunk !== "string") {
					throw new TypeError("Expected JSON text.")
				}
				body += chunk
			}
			const step = decode(JSON.parse(body))
			calls.push(step)
			bodies.set(step, Buffer.byteLength(body))
			if (step.input === "Do not keep this interrupted marker.") {
				response.once("close", () => {
					aborted.add(step)
				})
				return
			}
			const scripted = script?.(step)
			if (scripted !== undefined) {
				if ("frames" in scripted) {
					response.writeHead(200, { "content-type": CUSTOM_HARNESS_STREAM_TYPE })
					for await (const frame of scripted.frames) {
						response.write(`${JSON.stringify(frame)}\n`)
					}
					response.end()
					return
				}
				response
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify(scripted))
				return
			}
			let result: CustomHarnessResponse
			if (step.input === restartedApprovalPrompt("custom")) {
				const returned = step.tool_results[0]
				if (returned === undefined) {
					result = {
						version: 1,
						type: "tool_call",
						id: restartedApprovalCall,
						name: restartedApprovalTool,
						arguments: { text: "custom" },
					}
				} else if (returned.id !== restartedApprovalCall) {
					result = { version: 1, type: "error" }
				} else if (!returned.is_error && returned.text === "echo:custom") {
					result = reply("Approved echo:custom")
				} else if (
					returned.is_error &&
					/archived or deleted|authorization has changed/u.test(returned.text)
				) {
					result = reply("Connection unavailable.")
				} else {
					result = { version: 1, type: "error" }
				}
			} else if (step.input === "Fetch test order 42.") {
				result =
					step.tool_results.length === 0
						? {
								version: 1,
								type: "tool_call",
								id: "lookup-order",
								name: "lookup_order",
								arguments: { order: "42" },
							}
						: reply(`Order result: ${step.tool_results[0]?.text}`)
			} else if (step.input === "Ask before loading the order.") {
				result =
					step.tool_results.length === 0
						? {
								version: 1,
								type: "tool_call",
								id: "approve-order",
								name: "mcp__orders__lookup",
								arguments: {},
							}
						: reply(
								step.tool_results[0]?.is_error ? "Order lookup denied." : "Unexpected approval.",
							)
			} else if (step.input === "Save the animal." && step.tool_results.length === 0) {
				result = {
					version: 1,
					type: "tool_call",
					id: "save-animal",
					name: "write",
					arguments: { path: "/mnt/session/outputs/custom.txt", content: "marten\n" },
				}
			} else if (step.input === "Save the animal.") {
				result = step.tool_results.some((tool) => tool.id === "save-animal" && !tool.is_error)
					? reply("I saved it.")
					: { version: 1, type: "error" }
			} else if (step.input === "Which animal?") {
				result = step.history.some(({ user }) => user === "Remember the marten.")
					? reply("The animal was a marten.")
					: { version: 1, type: "error" }
			} else {
				result = reply("I will remember the marten.")
			}
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
		} catch {
			response.writeHead(400).end()
		}
	}
	const server = createServer((request, response) => {
		void serve(request, response)
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const { port } = server.address() as AddressInfo
	return {
		registration: { url: `http://127.0.0.1:${port}/step`, token: TOKEN },
		calls,
		bytes: (step: CustomHarnessRequest) => bodies.get(step) ?? 0,
		aborted,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
				server.closeAllConnections()
			}),
	}
}
