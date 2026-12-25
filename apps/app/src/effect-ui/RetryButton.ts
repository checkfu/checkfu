import { Button } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"
import type { CollectionError } from "./Collection.ts"

/** Reads again after a failure; nothing where the caller may not read, which reading again does not change. */
export const retryButton = <M>(
	h: Html.H<M>,
	error: Pick<typeof CollectionError.Type, "refused">,
	message: M,
) =>
	error.refused
		? null
		: Button(h, { size: "sm", variant: "outline" }).on("click", message).children("Try again")
