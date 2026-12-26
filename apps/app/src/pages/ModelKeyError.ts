import { ButtonLink } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"

const keyErrors = new Set(["model_authentication_error", "missing_api_key_error"])
export const isModelKeyError = (type: string) => keyErrors.has(type)

export const modelKeysLink = <M>(h: Html.H<M>) =>
	ButtonLink(h, "/models#provider-credentials", { size: "sm", variant: "outline" })
		.attrs({ target: "_blank", rel: "noopener" })
		.children("Open model provider keys (new tab)")
