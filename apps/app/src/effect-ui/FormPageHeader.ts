import { headerStyles } from "@checkfu/ui/header-styles"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"

// Create screens use the UiContext header layout without loading the
// collection and clipboard implementation needed by resource details.
export const FormPageHeader = <M>(h: Html.H<M>, title: string, breadcrumb: View.Content<M>) =>
	h.header
		.attrs(sx(headerStyles.header))
		.children(
			h.nav.attrs({ "aria-label": "Breadcrumb", ...sx(ui.hint) }).children(breadcrumb),
			h.div
				.attrs(sx(headerStyles.row))
				.children(
					h.div
						.attrs(sx(headerStyles.body))
						.children(
							h.div
								.attrs(sx(headerStyles.titleRow))
								.children(h.h1.attrs(sx(headerStyles.title)).children(title)),
						),
				),
		)
