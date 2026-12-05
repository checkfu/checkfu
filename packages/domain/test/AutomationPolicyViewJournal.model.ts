import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export class ReplyWritten extends Domain.Event("journal.reply_written", { text: Schema.String }) {}
export class HiddenReceipt extends Domain.Event("journal.hidden_receipt", {}) {}
export class TurnFinished extends Domain.Event("journal.turn_finished", {}) {}
export class WriteReply extends Domain.Command("WriteReply", {
	input: { id: Schema.String, text: Schema.String },
	events: [ReplyWritten, HiddenReceipt, TurnFinished],
}) {}
export class ReplyJournal extends Domain.Aggregate("ReplyJournal", {
	id: Schema.String,
	state: Schema.Struct({}),
	initial: {},
	commands: [WriteReply],
	keyOf: ({ id }) => id,
	decide: {
		WriteReply: (_, { text }) => [
			new ReplyWritten({ text }),
			new HiddenReceipt({}),
			new TurnFinished({}),
		],
	},
	evolve: {
		"journal.reply_written": (state) => state,
		"journal.hidden_receipt": (state) => state,
		"journal.turn_finished": (state) => state,
	},
}) {}
export class ReplyView extends Domain.View("ReplyView", {
	from: [ReplyJournal],
	key: ReplyJournal,
	state: Schema.Struct({}),
	initial: {},
	events: [ReplyWritten, TurnFinished],
	evolve: { "journal.hidden_receipt": (state) => state },
}) {}

const observation = {
	text: Schema.String,
	page: Schema.Int,
	replySeq: Schema.Int,
	completionSeq: Schema.Int,
	sourceSeq: Schema.Int,
	sameCommand: Schema.Boolean,
	correctStream: Schema.Boolean,
	complete: Schema.Boolean,
}
export class ReplyObserved extends Domain.Event("journal.reply_observed", observation) {}
export class ObserveReply extends Domain.Command("ObserveReply", {
	input: { id: Schema.String, ...observation },
	events: [ReplyObserved],
}) {}
export class ReplyObserver extends Domain.Aggregate("ReplyObserver", {
	id: Schema.String,
	state: Schema.Struct({}),
	initial: {},
	commands: [ObserveReply],
	keyOf: ({ id }) => id,
	decide: { ObserveReply: (_, { _tag, id: _id, ...found }) => [new ReplyObserved(found)] },
	evolve: { "journal.reply_observed": (state) => state },
}) {}
export class ReadReply extends Domain.Policy("ReadReply", {
	from: ReplyJournal,
	on: [TurnFinished],
}) {}
export const ReadReplyLive = ReadReply.toLayer(
	Effect.gen(function* () {
		const replies = yield* ReplyView
		const observations = yield* ReplyObserver
		return Effect.fn(function* ({ source, envelope }) {
			yield* Effect.orDie(
				replies.get(source, { atLeast: { stream: envelope.stream, version: envelope.seq } }),
			)
			const completion = yield* replies.list(source, { order: "desc", take: 1 })
			const idle = completion.entries[0]
			if (idle?.event._tag !== "journal.turn_finished" || completion.cursor === null) {
				return
			}
			const page = yield* replies.list(source, { order: "desc", take: 1, after: completion.cursor })
			const reply = page.entries[0]
			if (reply?.event._tag !== "journal.reply_written") {
				return
			}
			yield* observations.send(
				new ObserveReply({
					id: source.id,
					text: reply.event.text,
					page: completion.cursor,
					replySeq: reply.envelope.seq,
					completionSeq: idle.envelope.seq,
					sourceSeq: envelope.seq,
					sameCommand: reply.envelope.commandId === envelope.commandId,
					correctStream: reply.envelope.stream === `ReplyView/${source.id}`,
					complete: page.cursor === null,
				}),
			)
		})
	}),
)
export class PolicyViewJournal extends Domain.Model("PolicyViewJournal", {
	aggregates: [ReplyJournal, ReplyObserver],
	views: [ReplyView],
	policies: [ReadReply],
	invariants: {
		TheViewUsesItsOwnSequenceAndMatchingCommand: (model) =>
			model.ReplyObserver.every(({ events }) =>
				events.every(
					(event, index) =>
						event.page === (index + 1) * 2 &&
						event.replySeq === index * 2 + 1 &&
						event.completionSeq === event.page &&
						event.sourceSeq === (index + 1) * 3 &&
						event.sameCommand &&
						event.correctStream &&
						event.complete === (index === 0),
				),
			),
	},
	sometimes: {
		FindsBothReplies: (model) => model.ReplyObserver.some(({ events }) => events.length === 2),
	},
}) {}
export class PolicyViewJournalApi extends Domain.Api("PolicyViewJournalApi", {
	model: PolicyViewJournal,
	commands: ["WriteReply"],
	views: [],
}) {}
