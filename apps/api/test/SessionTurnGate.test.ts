import { DEFAULT_WORKSPACE_ID, SessionId } from "@checkfu/sdk/Schemas"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { OAuthClientRegistry } from "../src/Connection/OAuthClientRegistry.ts"
import { InboundChannels } from "../src/Incoming/InboundChannels.ts"
import { sessionChannelMessage } from "../src/Incoming/SessionChannelMessages.ts"
import { sessionConnectionRequest } from "../src/Incoming/SessionConnectionRequests.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { TokenSigningTest } from "../src/Session/TokenSigning.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { WebhookSigningMasterKeyTest } from "../src/Webhooks/WebhookSigning.ts"

const TURN = 3
const session = SessionId.make(`sesn_${"0".repeat(24)}`)
const conversation = `chc_${"0".repeat(48)}`

interface Stored {
	readonly state?: { readonly status?: string; readonly turn?: number }
	readonly details?: {
		readonly deleted?: boolean
		readonly archived?: boolean
		readonly interrupted?: boolean
	}
	readonly tenantId?: string
	readonly directory?: string
}

/** The tools a turn calls, on a session stored so, with the workspaces they went on to use. */
const callTools = ({ state, details, tenantId = "ws_own", directory = "" }: Stored) =>
	Effect.gen(function* () {
		const workspaces: Array<string> = []
		const actIn = (_: string, workspace: string) =>
			Effect.sync(() => {
				workspaces.push(workspace)
				return null
			})
		const stub = {
			getState: () => Effect.succeed({ status: "running", turn: TURN, ...state }),
			getDetails: () =>
				Effect.succeed({
					deleted: false,
					archived: false,
					interrupted: false,
					system_context_json: JSON.stringify({
						channel_conversation: conversation,
						connect_vault: `vlt_${"0".repeat(24)}`,
					}),
					...details,
				}),
			getMeta: () => Effect.succeed({ tenantId, agentId: "agnt_gate" }),
		}
		const calls = Effect.all([
			sessionChannelMessage(session, TURN, "", "Hello", []),
			// The arguments of v0.0.9, whose session objects outlive a deploy by a day.
			sessionChannelMessage(session, TURN, "", "Hello"),
			sessionConnectionRequest(session, TURN, "stripe"),
		])
		const answers = yield* calls.pipe(
			Effect.provideService(SessionClient, { forSession: () => stub } as never),
			Effect.provideService(TenantClient, {
				resolveSessionWorkspace: () => Effect.succeed(directory),
				forTenant: () => ({ getVault: () => Effect.succeed(null) }),
			} as never),
			Effect.provideService(InboundChannels, {
				send: (id: string, workspace: string) =>
					Effect.as(actIn(id, workspace), { status: "not_found" }),
				connectOrigin: actIn,
			} as never),
			Effect.provideService(OAuthClientRegistry, {} as never),
			Effect.provide([TokenSigningTest, WebhookSigningMasterKeyTest, Mac.layerWebCrypto]),
			Effect.provide(SecureRandom.layerWebCrypto),
			Effect.scoped,
		)
		return {
			answers: answers.map((answer) => (answer.ok ? "ok" : answer.message)),
			workspaces,
		}
	})

const ENDED = "The session has ended."
const STOPPED = "The turn is no longer running."

it.each<[string, Stored, string]>([
	["deleted", { details: { deleted: true } }, ENDED],
	["archived", { details: { archived: true } }, ENDED],
	["terminated", { state: { status: "terminated" } }, ENDED],
	["archived and idle", { details: { archived: true }, state: { status: "idle" } }, ENDED],
	["idle", { state: { status: "idle" } }, STOPPED],
	["in a later turn", { state: { turn: TURN + 1 } }, STOPPED],
	["interrupted", { details: { interrupted: true } }, STOPPED],
])(
	"lets a turn neither post nor offer a sign-in when its session is %s",
	async (_, stored, why) => {
		expect(await Effect.runPromise(callTools(stored))).toEqual({
			answers: [why, why, why],
			workspaces: [],
		})
	},
)

it.each<[string, Stored, string]>([
	["its own", {}, "ws_own"],
	["the directory's when it has none", { tenantId: "", directory: "ws_listed" }, "ws_listed"],
	["the default when neither names one", { tenantId: "" }, DEFAULT_WORKSPACE_ID],
])("acts for a running turn in the session's workspace: %s", async (_, stored, workspace) => {
	expect(await Effect.runPromise(callTools(stored))).toEqual({
		answers: [
			"No stored conversation has that ID.",
			"No stored conversation has that ID.",
			expect.stringContaining("No sign-in link can be made in this conversation"),
		],
		workspaces: [workspace, workspace, workspace],
	})
})
