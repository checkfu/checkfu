import { ButtonLink } from "@checkfu/ui/controls"
import type { Html } from "@effect/ui/html"

export const SignInNewTab = <M>(h: Html.H<M>) =>
	ButtonLink(h, "/sign-in", { size: "sm", variant: "outline" })
		.attrs({ target: "_blank", rel: "noopener" })
		.children("Sign in (new tab)")
