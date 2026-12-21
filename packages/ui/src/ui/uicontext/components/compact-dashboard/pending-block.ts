import type { Html } from "effect/ui/html"
export const PendingBlock = <M>(h: Html.H<M>, label: string, rows: number) =>
	h.div
		.attrs({ role: "status", "aria-busy": "true", "aria-label": label, class: "pending-block" })
		.children(Array.from({ length: rows }, (_, index) => h.div.key(String(index))))
