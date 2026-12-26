import { Button, Callout } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"

/** Says that the code of a form's checks could not be loaded. The form keeps what was typed. */
export const checksFailed = <M>(h: Html.H<M>, waiting: boolean, retry: M) =>
	Callout(h, "error", [
		"Could not load a part of this form. Your entries are still here. ",
		Button(h, { variant: "outline", size: "sm" })
			.disabled(waiting)
			.on("click", retry)
			.children("Try again"),
	])
