import { inboundChannelsPairingCodesCreate } from "@checkfu/sdk/fetch"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { apiRequest, errorMessage } from "../api.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ListWorkspaceItems, ReloadWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { distinctOptionLabels } from "../option-labels.ts"

const styles = stylex.create({
	panel: {
		display: "grid",
		gap: space.md,
		padding: space.lg,
		minWidth: 0,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
	},
	fields: { display: "grid", gap: space.sm },
	row: { display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" },
})

const Title = Html.ref("ChannelPairing.title", "h2")
const MakeButton = Html.ref("ChannelPairing.make", "button")
const ignoreFocusResult = () => Component.noop

const Made = Schema.Struct({ code: Schema.Redacted(Schema.String), expires_at: Schema.String })

const Message = UiSchema.TaggedEnum({
	Open: {},
	Close: {},
	Tick: { id: Schema.String, ticked: Schema.Boolean },
	MoreVaults: {},
	RetryVaults: {},
	Submit: {},
	Made: { made: Made },
	Failed: { message: Schema.String },
})

class MakePairingCode extends Command.Service<MakePairingCode>()("dashboard/MakePairingCode", {
	args: { id: Schema.String, vaults: Schema.Array(Schema.String) },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ id, vaults }) =>
		Effect.promise(async (signal) => {
			try {
				const { code, expires_at } = await apiRequest(inboundChannelsPairingCodesCreate, {
					path: { channel_id: id },
					body: { vault_ids: vaults },
					signal,
				})
				return Message.Made({ made: { code: Redacted.make(code), expires_at } })
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

/** Makes a code that links the chat account of whoever sends it to the bot to the chosen vaults. */
export const ChannelPairing = Html.component({
	name: "ChannelPairing",
	props: Schema.Struct({ id: Schema.String, vendor: Schema.String }),
	model: Schema.Struct({
		step: Schema.Literals(["closed", "choosing", "making"]),
		ticked: Schema.Array(Schema.String),
		made: Schema.NullOr(Made),
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		vaults: {
			query: ListWorkspaceItems,
			args: ({ model }) => (model.step === "closed" ? undefined : { kind: "vaults" as const }),
		},
	},
})
	.make({
		init: () => ({ step: "closed", ticked: [], made: null, error: null }),
		update: {
			Open: ($) =>
				$.evolve({ step: "choosing", ticked: [], made: null, error: null }).run(
					HtmlCommand.focus(Title, ignoreFocusResult),
				),
			Close: ($) =>
				$.model.step === "making"
					? $.model
					: $.evolve({ step: "closed", made: null, error: null }).run(
							HtmlCommand.focus(Title, ignoreFocusResult),
						),
			Tick: ($, { id, ticked }) => {
				const others = $.model.ticked.filter((vault) => vault !== id)
				return $.evolve({ ticked: ticked ? [...others, id] : others, error: null })
			},
			MoreVaults: ($) => $.loadMore("vaults"),
			RetryVaults: ($) => $.run(ReloadWorkspaceItems.make({ kind: "vaults" })),
			Submit: ($) =>
				$.model.step !== "choosing" || $.model.ticked.length === 0
					? $.model
					: $.evolve({ step: "making", error: null }).run(
							MakePairingCode.make({ id: $.props.id, vaults: $.model.ticked }),
						),
			Made: ($, { made }) =>
				$.evolve({ step: "closed", made }).run(HtmlCommand.focus(Title, ignoreFocusResult)),
			Failed: ($, { message }) =>
				$.evolve({ step: "choosing", error: message }).run(
					HtmlCommand.focus(MakeButton, ignoreFocusResult),
				),
		},
		view: (h, { step, ticked, made, error }) => {
			const { vendor } = h.props
			const panel = h.div.attrs({ "aria-labelledby": "channel-pairing", ...sx(styles.panel) })
			const title = (text: string) =>
				h.h2
					.ref(Title)
					.attrs({ id: "channel-pairing", tabindex: "-1", ...sx(ui.label) })
					.children(text)
			if (made !== null) {
				const code = Redacted.value(made.code)
				return panel.children(
					title("Pairing code"),
					h.div
						.attrs(sx(styles.row))
						.children(
							h.code.children(code),
							CopyButton(h, { key: code, props: { value: code, label: "Copy pairing code" } }),
						),
					h.p
						.attrs(sx(ui.hint))
						.children(
							`Send this code to the bot on ${vendor} as a direct message of its own. The bot replies when the account is linked. The code works once, until `,
							h.time
								.attr("datetime", made.expires_at)
								.children(new Date(made.expires_at).toLocaleTimeString()),
							", and is not shown again.",
						),
					h.div
						.attrs(sx(styles.row))
						.children(
							Button(h, { size: "sm" }).on("click", Message.Close()).children("Done"),
							Button(h, { size: "sm", variant: "outline" })
								.on("click", Message.Open())
								.children("Make another code"),
						),
				)
			}
			const intro = h.p
				.attrs(sx(ui.hint))
				.children(
					`Someone who sends the bot a code from here has their ${vendor} account linked to the vaults you choose. Their direct chats with the agent then use those vaults in place of the channel's.`,
				)
			if (step === "closed") {
				return panel.children(
					title("Link a person's account"),
					intro,
					h.div.children(
						Button(h, { size: "sm", variant: "outline" })
							.on("click", Message.Open())
							.children("Make a pairing code"),
					),
				)
			}
			const listed = valueOf(h.queries.vaults)
			const vaults = (listed?.items ?? []).filter(({ archived }) => !archived)
			const labelFor = distinctOptionLabels(vaults.map(({ id, name }) => ({ id, text: name })))
			const failure = errorOf(h.queries.vaults)?.message
			return panel.children(
				title("Link a person's account"),
				intro,
				h.form
					.attrs({ "aria-label": "Make a pairing code", ...sx(styles.fields) })
					.on("submit", Message.Submit())
					.children(
						h.fieldset
							.attrs(sx(styles.fields))
							.disabled(step === "making")
							.children(
								h.legend.attrs(sx(ui.label)).children("Vaults"),
								failure === undefined
									? null
									: Callout(h, "error", [
											`The vaults could not be loaded: ${failure} `,
											Button(h, { type: "button", size: "sm", variant: "ghost" })
												.on("click", Message.RetryVaults())
												.children("Try again"),
										]),
								listed === undefined && failure === undefined
									? h.p.attr("role", "status").children("Loading vaults…")
									: null,
								listed?.more._tag === "End" && vaults.length === 0
									? h.p.attrs(sx(ui.hint)).children("No active vaults. Create one first.")
									: null,
								vaults.map(({ id, name }) =>
									h.label
										.key(id)
										.attrs(sx(styles.row, ui.body))
										.children(
											h.input
												.attr("type", "checkbox")
												.checked(ticked.includes(id))
												.on("change", ({ checked }) => Message.Tick({ id, ticked: checked })),
											labelFor({ id, text: name }),
										),
								),
								listed === undefined || listed.more._tag === "End"
									? null
									: h.div.children(
											Button(h, { type: "button", size: "sm", variant: "ghost" })
												.disabled(listed.more._tag === "Loading")
												.on("click", Message.MoreVaults())
												.children("Load more vaults"),
										),
							),
						error === null ? null : Callout(h, "error", [error]),
						h.div.attrs(sx(styles.row)).children(
							Button(h, { type: "submit", size: "sm" })
								.ref(MakeButton)
								.disabled(step === "making" || ticked.length === 0)
								.children(step === "making" ? "Making…" : "Make code"),
							Button(h, { type: "button", size: "sm", variant: "ghost" })
								.disabled(step === "making")
								.on("click", Message.Close())
								.children("Cancel"),
						),
					),
			)
		},
	})
	.pipe(
		Component.provide([
			ListWorkspaceItems.layer,
			ReloadWorkspaceItems.layer,
			MakePairingCode.layer,
		]),
	)
