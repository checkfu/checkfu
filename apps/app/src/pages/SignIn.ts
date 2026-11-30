import { Button, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { Logo } from "@checkfu/ui/logo-view"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { signIn } from "../api.ts"
import { Navigate } from "../effect-ui/Navigation.ts"

const styles = stylex.create({
	main: {
		display: "flex",
		minHeight: "100svh",
		alignItems: "center",
		justifyContent: "center",
		paddingInline: space.page,
	},
	form: {
		display: "flex",
		flexDirection: "column",
		gap: space.page,
		width: "100%",
		maxWidth: "24rem",
	},
	logo: { height: 24, width: "auto", alignSelf: "flex-start" },
})

const SignInMessage = UiSchema.TaggedEnum({
	SubmittedKey: { key: Schema.Redacted(Schema.String) },
	SucceededAuthenticate: {},
	FailedAuthenticate: { message: Schema.String },
})

export class Authenticate extends Command.Service<Authenticate>()("dashboard/Authenticate", {
	args: { key: Schema.Redacted(Schema.String) },
	success: SignInMessage,
}) {
	static readonly layer = this.toLayer(({ key }) =>
		Effect.promise(async () => {
			const result = await signIn(Redacted.value(key)).catch(() => "failed" as const)
			if (result === "ok") {
				return SignInMessage.SucceededAuthenticate()
			}
			return SignInMessage.FailedAuthenticate({
				message:
					result === "rejected"
						? "That key was not accepted."
						: "Could not reach the API. Try again.",
			})
		}),
	)
}

export const SignIn = Html.component({
	name: "SignIn",
	props: Schema.Struct({ redirect: Schema.optionalKey(Schema.String) }),
	model: Schema.Struct({ error: Schema.NullOr(Schema.String) }),
	message: SignInMessage,
	restore: false,
})
	.make({
		init: () => ({ error: null }),
		update: {
			SubmittedKey: ($, { key }) => $.evolve({ error: null }).run(Authenticate.make({ key })),
			SucceededAuthenticate: ($) => $.run(Navigate.make({ href: $.props.redirect ?? "/sessions" })),
			FailedAuthenticate: ($, { message }) => $.evolve({ error: message }),
		},
		view: (h, { error }) =>
			h.main.attrs(sx(styles.main)).children(
				h.form
					.attrs(sx(styles.form))
					.on("submit", ({ fields }) =>
						SignInMessage.SubmittedKey({ key: Redacted.make(fields.key ?? "") }),
					)
					.children(
						Logo(h, styles.logo),
						Field(
							h,
							{
								id: "sign-in-key",
								label: "API key",
								description:
									"The CHECKFU_API_KEY of this deployment. The dashboard checks it and keeps it on the server. Your browser only keeps a signed session that expires in seven days.",
								...(error === null ? {} : { error }),
							},
							(attrs) => [
								Input(h, { invalid: error !== null }).attrs({
									...attrs,
									type: "password",
									autocomplete: "current-password",
									name: "key",
									required: "",
								}),
							],
						),
						Button(h, { type: "submit", style: ui.fullWidth })
							.disabled(h.isRunning(Authenticate))
							.children("Sign in"),
					),
			),
	})
	.pipe(Component.provide(Authenticate.layer))
