import type { Html } from "effect/ui/html"

/** What stands in for a part of a page while its code loads, or once it could not. */
export const loadingPart = <M>(h: Html.H<M>, result: { readonly _tag: string }, part: string) =>
	result._tag === "Failure"
		? h.p.attr("role", "alert").children(`Could not load the ${part}. Reload the page.`)
		: h.p.attr("role", "status").children(`Loading ${part}…`)
