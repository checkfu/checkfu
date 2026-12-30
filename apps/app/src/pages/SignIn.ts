import { Button, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { Logo } from "../effect-ui/Logo.ts"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { signIn } from "../auth-actions.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { ReadRole } from "../effect-ui/WorkspaceRole.ts"
import { Navigate } from "../effect-ui/Navigation.ts"

const styles = stylex.create({
	main: {
		display: "flex",
		minHeight: "100svh",
		backgroundColor: "light-dark(#f6f8f7, #181b1a)",
		alignItems: "center",
		justifyContent: "center",
		paddingInline: space.page,
	},
	form: {
		display: "flex",
		flexDirection: "column",
		gap: space.page,
		width: "100%",
		maxWidth: "27rem",
		padding: space.xxl,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		backgroundColor: color.background,
	},
	logo: { height: 24, width: "auto", alignSelf: "flex-start" },
	title: { fontSize: "1.5rem", letterSpacing: "-0.028em", fontWeight: 600 },
	intro: { display: "flex", flexDirection: "column", gap: space.sm },
	helpSummary: { cursor: "pointer" },
	helpText: { marginTop: space.sm, overflowWrap: "anywhere" },
})

const SignInKey = Html.ref("SignIn.key", "input")

const SignInMessage = UiSchema.TaggedEnum({
	SubmittedKey: { key: Schema.Redacted(Schema.String) },
	SucceededAuthenticate: {},
	FailedAuthenticate: { message: Schema.String },
})
const SignInEvent = UiSchema.TaggedEnum({ Authenticated: {} })
const signInErrors = {
	empty: "Enter your deployment API key.",
	rejected:
		"That key was not accepted. Use the deployment’s root key or an active key tied to a workspace member. Service keys cannot sign in.",
	oversized: "That entry is too long. Paste only the API key.",
	limited: "Too many sign-in attempts from your network. Wait 10 seconds, then try again.",
	failed: "Could not reach the API. Try again.",
}

class Authenticate extends Command.Service<Authenticate>()("dashboard/Authenticate", {
	args: {
		key: Schema.Redacted(Schema.String),
		overPage: Schema.Boolean,
		next: Schema.String,
	},
	success: SignInMessage,
	invalidates: ({ overPage }) => (overPage ? [ReadRole] : []),
}) {
	static readonly layer = this.toLayer(({ key, overPage, next }) =>
		Effect.promise(async () => {
			const result = await signIn(Redacted.value(key), { overPage, next }).catch(
				() => "failed" as const,
			)
			if (result === "ok") {
				return SignInMessage.SucceededAuthenticate()
			}
			return SignInMessage.FailedAuthenticate({ message: signInErrors[result] })
		}),
	)
}

export const SignIn = Html.component({
	name: "SignIn",
	props: Schema.Struct({
		redirect: Schema.optionalKey(Schema.String),
		embedded: Schema.optionalKey(Schema.Boolean),
		description: Schema.optionalKey(Schema.String),
		idPrefix: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({ error: Schema.NullOr(Schema.String) }),
	message: SignInMessage,
	events: SignInEvent,
	restore: false,
})
	.make({
		init: () => ({ error: null }),
		update: {
			SubmittedKey: ($, { key }) =>
				$.evolve({ error: null }).run(
					Authenticate.make({
						key,
						overPage: $.props.embedded === true,
						next: $.props.redirect ?? "/sessions",
					}).pipe(Command.afterRefetch("5 seconds")),
				),
			SucceededAuthenticate: ($) =>
				$.props.embedded === true
					? $.emit(SignInEvent.Authenticated())
					: $.run(Navigate.make({ href: $.props.redirect ?? "/sessions", replace: true })),
			FailedAuthenticate: ($, { message }) =>
				$.evolve({ error: message }).run(HtmlCommand.focus(SignInKey, () => Component.noop)),
		},
		view: (h, { error }) => {
			const embedded = h.props.embedded === true
			const pending = h.isRunning(Authenticate)
			const description = [h.props.description, "Use the same API key to keep what you entered."]
				.filter(Boolean)
				.join(" ")
			const idPrefix = h.props.idPrefix ?? "sign-in"
			const descriptionId = `${idPrefix}-description`
			const form = h.form
				.attrs(sx(styles.form))
				.on("submit", ({ fields }) =>
					SignInMessage.SubmittedKey({ key: Redacted.make(fields.key ?? "") }),
				)
				.children(
					embedded ? null : Logo(h, styles.logo),
					embedded
						? h.div
								.attrs(sx(styles.intro))
								.children(
									h.h2.attrs(sx(styles.title)).children("Sign in to continue"),
									h.p.attrs({ id: descriptionId, ...sx(ui.body) }).children(description),
								)
						: h.h1.attrs(sx(styles.title)).children("Sign in to Checkfu"),
					Field(
						h,
						{
							id: `${idPrefix}-key`,
							label: "API key",
							...(error === null ? {} : { error }),
						},
						(attrs) => [
							Input(h, { invalid: error !== null })
								.ref(SignInKey)
								.disabled(pending)
								.onMount(FocusOnMount({ enabled: embedded }))
								.attrs({
									...attrs,
									"aria-describedby": embedded
										? [descriptionId, attrs["aria-describedby"]].filter(Boolean).join(" ")
										: attrs["aria-describedby"],
									type: "password",
									autocomplete: "current-password",
									name: "key",
									required: "",
								}),
						],
					),
					Button(h, { type: "submit", style: ui.fullWidth })
						.disabled(pending)
						.children(pending ? "Signing in…" : "Sign in"),
					h.details
						.attrs(sx(ui.hint))
						.children(
							h.summary.attrs(sx(styles.helpSummary)).children("Find your API key"),
							h.p
								.attrs(sx(styles.helpText))
								.children(
									"A service key can call the API but cannot sign in to the dashboard. If you were invited, use the key shown when you accepted. If you no longer have it, ask the person who invited you for another key.",
								),
							h.p
								.attrs(sx(styles.helpText))
								.children(
									"After ",
									h.code.children("checkfu deploy"),
									", open the file listed next to API key in the deploy output. Copy its ",
									h.code.children("api_key"),
									" value.",
								),
							h.p
								.attrs(sx(styles.helpText))
								.children(
									"For a specific stage, open ",
									h.code.children("deploy/stages/<stage>/.env"),
									" in your Checkfu config folder and copy ",
									h.code.children("CHECKFU_API_KEY"),
									". For a manual deployment, use that variable from your server configuration.",
								),
							h.p
								.attrs(sx(styles.helpText))
								.children(
									"Your config folder is ",
									h.code.children("~/.config/checkfu"),
									" on macOS or Linux, or ",
									h.code.children(String.raw`%APPDATA%\checkfu`),
									" on Windows. If you set ",
									h.code.children("CHECKFU_CONFIG_DIR"),
									" or use ",
									h.code.children("$XDG_CONFIG_HOME/checkfu"),
									", use that folder.",
								),
						),
				)
			return embedded ? form : h.main.attrs(sx(styles.main)).children(form)
		},
	})
	.pipe(Component.provide(Authenticate.layer))
