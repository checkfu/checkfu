import * as Domain from "@alchemy.run/domain"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { CommitModelReply } from "../src/Session/CommitModelReply.command.ts"
import { CreateSession } from "../src/Session/CreateSession.command.ts"
import { RecordModelRequestStart } from "../src/Session/RecordModelRequestStart.command.ts"
import { SelectSessionRuntime } from "../src/Session/SelectSessionRuntime.command.ts"
import { SendUserInterrupt } from "../src/Session/SendUserInterrupt.command.ts"
import { messageContent, SendUserMessage } from "../src/Session/SendUserMessage.command.ts"
import { Session } from "../src/Session/Session.aggregate.ts"
import { SessionId } from "../src/Session/Session.id.ts"
import { SessionView } from "../src/Session/SessionView.view.ts"
import { TurnInput } from "../src/Session/TurnInput.view.ts"

class RuntimeSelectionModel extends Domain.Model("RuntimeSelectionModel", {
	aggregates: [Session],
	views: [SessionView, TurnInput],
}) {}

it.live("keeps turn ownership immutable and imports the published turn at an idle switch", () =>
	Effect.gen(function* () {
		const sessions = yield* Session
		const inputs = yield* TurnInput
		const views = yield* SessionView
		const session_id = SessionId.make("sess_runtime_choice")
		const reference = Session.ref(session_id)
		const first = { harness: "deepseek", model: { id: "deepseek-flash" } } as const
		const second = { harness: "opencode", model: { id: "claude-sonnet-5-5" } } as const
		const select = (selection: typeof first | typeof second) =>
			sessions.send(new SelectSessionRuntime({ session_id, ...selection }))
		const message = (text: string) =>
			sessions.send(new SendUserMessage({ session_id, content: messageContent(text) }))
		const busy = { _tag: "Failure", failure: { _tag: "SessionRuntimeBusy" } }

		yield* sessions.send(
			new CreateSession({
				session_id,
				agent_id: "agent_original",
				agent_version: 3,
				environment_id: "env_original",
				title: null,
			}),
		)
		expect((yield* select(first)).events).toMatchObject([
			{ _tag: "session.runtime_selected", ...first, generation: 1 },
		])
		expect((yield* select(first)).events).toEqual([])
		expect((yield* message("Retain my published input.")).events).toContainEqual(
			expect.objectContaining({
				_tag: "session.status_running",
				turn: 1,
				runtime: { ...first, generation: 1 },
			}),
		)
		expect(yield* Effect.result(select(second))).toMatchObject(busy)
		const request = { session_id, turn: 1, request_seq: 1, model_request_start_id: "request_1" }
		yield* sessions.send(new RecordModelRequestStart(request))
		yield* sessions.send(
			new CommitModelReply({
				...request,
				thinking: null,
				content: [{ type: "text", text: "Published response." }],
				model_usage: { input_tokens: 5, output_tokens: 3 },
				stop_reason: { type: "end_turn" },
			}),
		)

		yield* select(second)
		const admission = yield* message("Next runtime.")
		const input = yield* inputs.get(reference, { atLeast: admission })
		expect(Option.getOrNull(input)).toMatchObject({
			runtime: { ...second, generation: 2 },
			published: [
				{ turn: 1, user: "Retain my published input.", assistant: "Published response." },
			],
			input: ["Next runtime."],
		})
		const stop = yield* sessions.send(new SendUserInterrupt({ session_id }))
		expect(stop.events).toMatchObject([
			{ _tag: "user.interrupt", turn: 2, runtime: { ...second, generation: 2 } },
		])
		expect(yield* Effect.result(select(first))).toMatchObject(busy)
		const visible = yield* views.get(reference, { atLeast: stop })
		expect(Option.getOrNull(visible)).toMatchObject({
			agent_id: "agent_original",
			agent_version: 3,
			environment_id: "env_original",
			runtime: { ...second, generation: 2 },
		})
	}).pipe(
		Effect.provide(RuntimeSelectionModel.layer(Layer.empty).pipe(Layer.provide(Domain.InMemory))),
		Effect.scoped,
	),
)
