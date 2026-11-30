import { sx } from "@checkfu/ui/sx"
import type { Style } from "@checkfu/ui/sx"
import type { Html } from "@effect/ui/html"
import logo from "../checkfu-logo.svg?no-inline"

export const Logo = <M>(h: Html.H<M>, style: Style) =>
	h.svg
		.attrs({
			viewBox: "48 41 561 134",
			role: "img",
			"aria-label": "Checkfu",
			...sx(style),
		})
		.children(h.use.attr("href", logo + "#logo"))
