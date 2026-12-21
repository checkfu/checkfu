import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { shellStyles } from "./shell-styles.ts"
import { sx } from "./sx.ts"

// Keep the frame and its navigation mounted while a page replaces its content.
export const AppFrame = <
	M,
	Skip extends View.Input<M, unknown>,
	Sidebar extends View.Input<M, unknown>,
	Main extends View.Input<M, unknown>,
>(
	h: Html.H<M>,
	skip: Skip,
	sidebar: Sidebar,
	main: Main,
) =>
	h.div
		.attrs(sx(shellStyles.root))
		.children(skip, sidebar, h.div.attr("class", "frame-panel").children(main))
