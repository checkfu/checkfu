import { DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { Command, Component, Head, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { retryButton } from "../effect-ui/RetryButton.ts"
import { errorOf, listOf } from "../effect-ui/query-result.ts"
import { dashboardFetch } from "../dashboard-fetch.ts"
import { refuseOtherKey } from "../other-key.ts"

const Updated = Query.Tag("dashboard/SignIns")
const Active = Schema.Struct({
	current: Schema.String,
	sessions: Schema.Array(
		Schema.Struct({ id: Schema.String, created_at: Schema.Finite, expires_at: Schema.Finite }),
	),
})
const decode = Schema.decodeUnknownSync(Active)
const read = async (signal: AbortSignal) => {
	const response = await dashboardFetch("/auth/sessions", { signal, cache: "no-store" })
	if (!response.ok) {
		throw new Error("Could not load sign-ins. Sign in again and retry.")
	}
	return decode(await response.json())
}
class SignInList extends Query.Service<SignInList>()("dashboard/SignInList", {
	args: {},
	success: Active,
	error: CollectionError,
	tags: [Updated],
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({ try: read, catch: collectionError }),
	)
}
const State = UiSchema.TaggedEnum({
	Idle: {},
	Confirm: { id: Schema.String },
	Revoking: {},
	Failed: { message: Schema.String },
})
const Message = UiSchema.TaggedEnum({
	Select: { id: Schema.String },
	Cancel: {},
	Retry: {},
	Confirm: {},
	Done: {},
	Failed: { message: Schema.String },
})
const revoke = async (id: string, signal: AbortSignal) => {
	const response = await dashboardFetch("/auth/sessions/" + encodeURIComponent(id), {
		method: "DELETE",
		signal,
	})
	refuseOtherKey(response)
	if (!response.ok && response.status !== 404) {
		throw new Error("Could not end the sign-in. Try again.")
	}
}
class End extends Command.Service<End>()("dashboard/RevokeSignIn", {
	args: { id: Schema.String },
	success: Message,
	invalidates: () => [Updated],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				await revoke(id, signal)
				return Message.Done()
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}
class Reload extends Command.Service<Reload>()("dashboard/ReloadSignIns", {
	args: {},
	invalidates: () => [Updated],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
export const SignIns = Html.component({
	name: "SignIns",
	props: Schema.Struct({}),
	model: Schema.Struct({ state: State }),
	message: Message,
	restore: false,
	queries: { active: { query: SignInList, args: () => ({}) } },
})
	.make({
		head: () => [Head.title("Sign-ins · Checkfu")],
		init: () => ({ state: State.Idle() }),
		update: {
			Select: ($, { id }) => $.evolve({ state: State.Confirm({ id }) }),
			Retry: ($) => $.run(Reload.make({})),
			Cancel: ($) => $.evolve({ state: State.Idle() }),
			Confirm: ($) =>
				$.model.state._tag === "Confirm"
					? $.evolve({ state: State.Revoking() }).run(End.make({ id: $.model.state.id }))
					: $.model,
			Done: ($) => $.evolve({ state: State.Idle() }),
			Failed: ($, { message }) => $.evolve({ state: State.Failed({ message }) }),
		},
		view: (h, { state }) => {
			const data = listOf(h.queries.active, ({ sessions }) => sessions)
			const error = errorOf(h.queries.active)
			return h.div.children(
				PageHeader(h, { title: "Sign-ins", focus: true }),
				h.p.children("Active browsers using your key. Use Sign out to end this browser’s access."),
				error === undefined
					? null
					: Callout(h, "error", [error.message, " ", retryButton(h, error, Message.Retry())]),
				state._tag === "Failed" ? Callout(h, "error", [state.message]) : null,
				data === undefined
					? error === undefined
						? h.p.attr("role", "status").children("Loading sign-ins…")
						: null
					: DataTable(h, {
							label: "Sign-ins",
							stackOnSmall: true,
							rows: data.sessions,
							rowKey: (row) => row.id,
							empty: "No active sign-ins.",
							columns: [
								{
									key: "browser",
									heading: "Sign-in",
									cell: ({ id }) => (id === data.current ? "This browser" : id.slice(-8)),
								},
								{
									key: "start",
									heading: "Started",
									namedWhenStacked: true,
									cell: (row) => new Date(row.created_at).toLocaleString(),
								},
								{
									key: "expires",
									heading: "Expires",
									namedWhenStacked: true,
									cell: (row) => new Date(row.expires_at).toLocaleString(),
								},
								{
									key: "actions",
									heading: "Access",
									cell: ({ id }) =>
										id === data.current
											? "Current"
											: state._tag === "Confirm" && state.id === id
												? h.div.children(
														Button(h, { size: "sm" })
															.on("click", Message.Confirm())
															.children("Confirm sign-out"),
														Button(h, { size: "sm", variant: "outline" })
															.on("click", Message.Cancel())
															.children("Cancel"),
													)
												: Button(h, { size: "sm", variant: "outline" })
														.disabled(state._tag === "Revoking")
														.on("click", Message.Select({ id }))
														.children("End sign-in"),
								},
							],
						}),
			)
		},
	})
	.pipe(Component.provide([SignInList.layer, Reload.layer, End.layer]))
