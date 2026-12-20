// @vitest-environment happy-dom
import { PageHeader } from "@checkfu/ui/compact-page-header"
import { Schema } from "effect"
import { Html, BrowserHost } from "effect/ui/html"
import { expect, it } from "vitest"
import { mountView } from "./native-dom.ts"

const Header = Html.component({
	name: "PageHeaderScene",
	props: Schema.Struct({ crumbs: Schema.Array(Schema.String) }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: {},
	view: (h) =>
		PageHeader(h, {
			title: "Workflow recipes",
			breadcrumb: [
				...h.props.crumbs.map((crumb) => h.a.attr("href", `/${crumb}`).children(crumb)),
				null,
			],
		}),
})

const breadcrumbOf = async (crumbs: ReadonlyArray<string>) => {
	const view = await mountView("/automations/new", (container) =>
		BrowserHost.mountEffect(Header, { crumbs }, container),
	)
	return view.getByRole("navigation", { name: "Breadcrumb" }).textContent
}

it("puts a separator between breadcrumb items and none around a single one", async () => {
	expect(await breadcrumbOf(["Automations", "New automation"])).toBe("Automations / New automation")
	expect(await breadcrumbOf(["Automations"])).toBe("Automations")
})
