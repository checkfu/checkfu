import type { Html } from "@effect/ui/html"
import { mark, markOutline, wordmark } from "./logo-paths.ts"
import { sx } from "./ui/uicontext/components/compact-dashboard/sx.ts"
import type { Style } from "./ui/uicontext/components/compact-dashboard/sx.ts"

export const Logo = <M>(h: Html.H<M>, style?: Style) =>
	h.svg
		.attrs({
			viewBox: "48 41 561 134",
			fill: "none",
			role: "img",
			"aria-label": "Checkfu",
			...sx(style),
		})
		.children(
			h.mask
				.attrs({
					id: "checkfu-mark",
					maskUnits: "userSpaceOnUse",
					x: "49",
					y: "42",
					width: "80",
					height: "132",
					fill: "black",
				})
				.children(
					h.rect.attrs({ fill: "white", x: "49", y: "42", width: "80", height: "132" }),
					h.path.attr("d", mark),
				),
			h.path.attrs({ d: mark, fill: "currentColor" }),
			h.path.attrs({ d: markOutline, fill: "currentColor", mask: "url(#checkfu-mark)" }),
			h.path.attrs({ d: wordmark, fill: "currentColor" }),
		)
