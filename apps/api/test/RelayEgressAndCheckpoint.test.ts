import { conversationName } from "@checkfu/harnesses/session-protocol"
import { describe, expect, it } from "vitest"
import { sandboxCommand } from "../src/Sandbox/Sandboxes.ts"
import {
	createMachineEgress,
	createWorkspaceFetch,
	NATIVE_RELAY_CONVERSATION_HEADER,
	NATIVE_RELAY_ORIGIN,
	resolveRelayConversation,
} from "../src/Workspace/MachineEgress.ts"

describe("PR 9: pre-createMachineEgress native relay hook and sandbox UID command wrapping", () => {
	it("routes NATIVE_RELAY_ORIGIN requests for the owning session directly to the relay handler", async () => {
		const sessionId = "ses_alpha"
		const generation2 = conversationName(sessionId, 2)
		const relayed: Array<{
			readonly conversation: string
			readonly url: string
			readonly header: string | null
			readonly auth: string | null
		}> = []
		const egressCalls: Array<string> = []

		const workspaceFetch = createWorkspaceFetch({
			sessionId,
			egress: createMachineEgress({
				allowedHosts: () => ["api.github.com"],
				fetch: async (request) => {
					egressCalls.push(request.url)
					return new Response("external-ok", { status: 200 })
				},
			}),
			relay: async (conversation, request) => {
				relayed.push({
					conversation,
					url: request.url,
					header: request.headers.get(NATIVE_RELAY_CONVERSATION_HEADER),
					auth: request.headers.get("authorization"),
				})
				return new Response("relay-ok", { status: 200 })
			},
		})

		// Default conversation (root session)
		const rootRes = await workspaceFetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/v1/messages`, {
				method: "POST",
				headers: { authorization: "Bearer lease-1" },
				body: "{}",
			}),
		)
		expect(rootRes.status).toBe(200)
		expect(await rootRes.text()).toBe("relay-ok")

		// Runtime generation belonging to the same session
		const genRes = await workspaceFetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/mcp`, {
				method: "POST",
				headers: {
					authorization: "Bearer lease-2",
					[NATIVE_RELAY_CONVERSATION_HEADER]: generation2,
				},
				body: "{}",
			}),
		)
		expect(genRes.status).toBe(200)
		expect(relayed).toEqual([
			{
				conversation: sessionId,
				url: `${NATIVE_RELAY_ORIGIN}/v1/messages`,
				header: null,
				auth: "Bearer lease-1",
			},
			{
				conversation: generation2,
				url: `${NATIVE_RELAY_ORIGIN}/mcp`,
				header: null,
				auth: "Bearer lease-2",
			},
		])
		expect(egressCalls).toEqual([])

		// Forged cross-session conversation is rejected with 403 and never falls through to egress.
		const crossSession = await workspaceFetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/mcp`, {
				method: "POST",
				headers: { [NATIVE_RELAY_CONVERSATION_HEADER]: conversationName("ses_other", 1) },
			}),
		)
		expect(crossSession.status).toBe(403)
		expect(egressCalls).toEqual([])

		// Non-relay traffic still enforces allowed_hosts (C15).
		const blocked = await workspaceFetch(new Request("https://example.com/secret"))
		expect(blocked.status).toBe(403)
		const allowed = await workspaceFetch(
			new Request("https://api.github.com/repos/checkfu/checkfu"),
		)
		expect(allowed.status).toBe(200)
		expect(egressCalls).toEqual(["https://api.github.com/repos/checkfu/checkfu"])
	})

	it("returns 503 when NATIVE_RELAY_ORIGIN is requested without a configured relay handler", async () => {
		const workspaceFetch = createWorkspaceFetch({
			sessionId: "ses_alpha",
			egress: createMachineEgress({
				allowedHosts: () => null,
				fetch: async () => new Response("unexpected", { status: 200 }),
			}),
		})
		const response = await workspaceFetch(new Request(`${NATIVE_RELAY_ORIGIN}/mcp`))
		expect(response.status).toBe(503)
		expect(
			resolveRelayConversation("ses_alpha", new Request("https://api.github.com/repos")),
		).toBeNull()
	})

	it("wraps sandbox commands under an unprivileged Unix user when requested", () => {
		expect(sandboxCommand(["bash", "-c", "id"])).toEqual(["bash", "-c", "id"])
		expect(sandboxCommand(["bash", "-c", "id"], { user: "agent" })).toEqual([
			"setpriv",
			"--reuid=agent",
			"--regid=agent",
			"--init-groups",
			"--",
			"bash",
			"-c",
			"id",
		])
		expect(sandboxCommand(["node", "-e", "console.log(1)"], { user: "harness" })).toEqual([
			"setpriv",
			"--reuid=harness",
			"--regid=harness",
			"--init-groups",
			"--",
			"node",
			"-e",
			"console.log(1)",
		])
		expect(sandboxCommand(["id"], { user: "agent", env: { HOME: "" } })).toEqual([
			"setpriv",
			"--reuid=agent",
			"--regid=agent",
			"--init-groups",
			"--",
			"sh",
			"-c",
			'export HOME=; exec "$@"',
			"command",
			"id",
		])
		expect(() => sandboxCommand(["id"], { user: "root; rm -rf /" })).toThrow(RangeError)
	})
})
