import { MAX_LIVE_AUTOMATIONS } from "@checkfu/domain/Automation"
import { LISTED } from "@checkfu/domain/Listing"
import { SessionId } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeAutomationListingRow } from "../src/Workflow/AutomationArchive.ts"
import {
	SESSION_AUTOMATION_MCP_NAME,
	SESSION_AUTOMATION_MCP_URL,
} from "../src/Workflow/SessionAutomationConnector.ts"
import { makeSessionAutomations } from "../src/Workflow/SessionAutomations.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

it("lets a Session's follow-up take the workspace's last Automation, and refuses the next", async () => {
	const asked = Deferred.makeUnsafe<void>()
	const answer = Deferred.makeUnsafe<void>()
	const { layer, closeAll } = makePiDurableTestLayer(async (model) => {
		await Effect.runPromise(Deferred.succeed(asked, undefined))
		await Effect.runPromise(Deferred.await(answer))
		return makeAssistantReply(model, null, "Scheduled.", 1, 1)
	})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const post = (path: string, body: Schema.JsonObject) =>
					Effect.gen(function* () {
						const sent = yield* sendRequest(fetch, {
							method: "POST",
							path,
							headers: AUTH_HEADERS,
							body,
						})
						const reply = yield* Effect.promise(() => sent.json())
						expect(reply).not.toHaveProperty("error")
						return reply as { readonly id: string }
					})
				const agent = yield* post("/v1/agents", {
					name: "Reminder",
					model: "anthropic/claude-opus-4-8",
					mcp_servers: [
						{ type: "url", name: SESSION_AUTOMATION_MCP_NAME, url: SESSION_AUTOMATION_MCP_URL },
					],
					tools: [{ type: "mcp_toolset", mcp_server_name: SESSION_AUTOMATION_MCP_NAME }],
				})
				const environment = yield* post("/v1/environments", { name: "Reminder" })
				const session = yield* post("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				yield* post(`/v1/sessions/${session.id}/events`, {
					events: [{ type: "user.message", content: [{ type: "text", text: "Remind me." }] }],
				})
				yield* Deferred.await(asked)

				const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
				yield* tenant.recordListingRows(
					Array.from({ length: MAX_LIVE_AUTOMATIONS - 1 }, (_, index) =>
						makeAutomationListingRow({
							id: `auto_other_${index}`,
							workspace_id: DEFAULT_WORKSPACE_ID,
							created_at: index,
							name: `Other ${index}`,
							revision: 1,
							agent_id: null,
							status: LISTED,
						}),
					),
					[],
				)
				const { invoke } = yield* makeSessionAutomations
				const followUp = (idempotency_key: string) =>
					invoke(SessionId.make(session.id), 1, "create_follow_up", {
						idempotency_key,
						name: "Check the build",
						schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
						start: "remind",
						nodes: {
							remind: {
								type: "message",
								session_id: session.id,
								text: "Check the build.",
								then: { out: null, error: null },
							},
						},
					})
				expect(yield* followUp("last")).toMatchObject({ status: "active" })
				expect(yield* Effect.flip(followUp("one-more"))).toMatchObject({
					message: "The workspace Automation limit is reached.",
				})
			}).pipe(
				Effect.ensuring(Deferred.succeed(answer, undefined)),
				Effect.scoped,
				Effect.provide(layer),
			),
		)
	} finally {
		await closeAll()
	}
})
