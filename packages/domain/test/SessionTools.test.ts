import * as Domain from "@alchemy.run/domain"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { ArchiveSession } from "../src/Session/ArchiveSession.command.ts"
import { CommitModelReply } from "../src/Session/CommitModelReply.command.ts"
import { CreateSession } from "../src/Session/CreateSession.command.ts"
import { RecordModelRequestStart } from "../src/Session/RecordModelRequestStart.command.ts"
import { messageContent, SendUserMessage } from "../src/Session/SendUserMessage.command.ts"
import { Session } from "../src/Session/Session.aggregate.ts"
import { SessionId } from "../src/Session/Session.id.ts"
import { SessionView } from "../src/Session/SessionView.view.ts"
import { UpdateSession } from "../src/Session/UpdateSession.command.ts"

class SessionToolsModel extends Domain.Model("SessionToolsModel", {
	aggregates: [Session],
	views: [SessionView],
}) {}

it.live("changes a session's tools only while no turn runs and shows them on the session", () =>
	Effect.gen(function* () {
		const sessions = yield* Session
		const views = yield* SessionView
		const session_id = SessionId.make("sess_tool_choice")
		const configuration = {
			overrides: JSON.stringify({ mcp_servers: [] }),
			mcp_server_credentials: JSON.stringify([
				{ mcp_server_name: "docs", credential_id: "cred_1", vault_id: "vlt_1" },
			]),
		}
		const update = (changes: ConstructorParameters<typeof UpdateSession>[0]["changes"]) =>
			Effect.result(sessions.send(new UpdateSession({ session_id, changes })))

		yield* sessions.send(
			new CreateSession({
				session_id,
				agent_id: "agent_tools",
				agent_version: 1,
				environment_id: "env_tools",
				title: null,
			}),
		)
		yield* sessions.send(new SendUserMessage({ session_id, content: messageContent("Go") }))
		expect(yield* update({ configuration })).toMatchObject({
			_tag: "Failure",
			failure: { _tag: "SessionToolsBusy" },
		})
		expect(yield* update({ title: "Still running" })).toMatchObject({ _tag: "Success" })

		const request = { session_id, turn: 1, request_seq: 1, model_request_start_id: "request_1" }
		yield* sessions.send(new RecordModelRequestStart(request))
		yield* sessions.send(
			new CommitModelReply({
				...request,
				thinking: null,
				content: [{ type: "text", text: "Done." }],
				model_usage: { input_tokens: 1, output_tokens: 1 },
				stop_reason: { type: "end_turn" },
			}),
		)
		const changed = yield* sessions.send(
			new UpdateSession({ session_id, changes: { configuration } }),
		)
		expect(changed.events).toMatchObject([{ _tag: "session.updated", configuration }])
		expect(
			Option.getOrNull(yield* views.get(Session.ref(session_id), { atLeast: changed })),
		).toMatchObject({
			overrides: configuration.overrides,
			mcp_server_credentials: [
				{ mcp_server_name: "docs", credential_id: "cred_1", vault_id: "vlt_1" },
			],
		})

		const cleared = yield* sessions.send(
			new UpdateSession({
				session_id,
				changes: { configuration: { overrides: null, mcp_server_credentials: "[]" } },
			}),
		)
		const view = Option.getOrNull(yield* views.get(Session.ref(session_id), { atLeast: cleared }))
		expect(view?.overrides).toBeUndefined()
		expect(view?.mcp_server_credentials).toEqual([])

		yield* sessions.send(new ArchiveSession({ session_id }))
		expect(yield* update({ configuration })).toMatchObject({
			_tag: "Failure",
			failure: { _tag: "SessionTerminated" },
		})
	}).pipe(
		Effect.provide(SessionToolsModel.layer(Layer.empty).pipe(Layer.provide(Domain.InMemory))),
		Effect.scoped,
	),
)
