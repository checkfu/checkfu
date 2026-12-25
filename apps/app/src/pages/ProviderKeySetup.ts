import { Button, Callout } from "@checkfu/ui/controls"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"

const AddKey = Html.ref("ProviderKeySetup.add", "button")
const CredentialForm = Component.lazy("InlineProviderCredentialForm", () =>
	import("./ProviderCredentialForm.ts").then(
		({ ProviderCredentialForm }) => ProviderCredentialForm,
	),
)

export const addProviderKey = <M>(h: Html.H<M>, open: M) =>
	Button(h, { type: "button", size: "sm", variant: "outline" })
		.ref(AddKey)
		.on("click", open)
		.children("Add provider key")

export const focusProviderKey = () => focusWhenLost(AddKey)

export const providerKeySetup = <M>(h: Html.H<M>, close: (id: string | null) => M) =>
	CredentialForm(h, {
		props: { embedded: true },
		onEmit: {
			Saved: ({ credential }) => close(credential.id),
			Canceled: () => close(null),
		},
		fallback: (result) =>
			result._tag === "Failure"
				? Callout(h, "error", [
						"Could not load the credential form. ",
						Button(h, { type: "button", size: "sm", variant: "outline" })
							.on("click", close(null))
							.children("Return to agent"),
					])
				: h.p.attr("role", "status").children("Loading credential form…"),
	})
