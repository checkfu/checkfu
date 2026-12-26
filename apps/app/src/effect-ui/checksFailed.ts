import { Button, Callout } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"

/**
 * Says that the code of a form's checks could not be loaded. After a new release the old code is gone,
 * so once a retry failed too, only a reload helps. No form keeps its entries over a reload.
 */
export const checksFailed = <M>(
	h: Html.H<M>,
	{ waiting, retried }: { readonly waiting: boolean; readonly retried: boolean },
	retry: M,
) =>
	Callout(h, "error", [
		"Could not load a part of this form. ",
		retried && !waiting
			? "Copy what you need and reload the page. A reload clears this form. "
			: "Your entries are still here. ",
		Button(h, { variant: "outline", size: "sm" })
			.disabled(waiting)
			.on("click", retry)
			.children("Try again"),
	])
