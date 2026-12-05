import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { Logo } from "./Logo.ts"
import { shellStyles } from "@checkfu/ui/shell-styles"
import { sx } from "@checkfu/ui/sx"
import { STORAGE_KEY } from "@checkfu/ui/theme-script"
import { Command, Component, Head, Query, Router, UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { errorMessage, signedIn, signOut } from "../api.ts"
import navigationIcons from "../dashboard-navigation.svg?no-inline"
import type { CatalogKind } from "../pages/Catalog.ts"
import { artifactSearch } from "../artifact-search.ts"
import { returnTo, signInSearch } from "../return-to.ts"
import { followsLink, hrefWith, Navigate } from "./Navigation.ts"
import { DashboardRoute } from "./routes.ts"

const SignIn = Component.lazy("SignIn", () =>
	import("../pages/SignIn.ts").then(({ SignIn }) => SignIn),
)
const Sessions = Component.lazy("Sessions", () =>
	import("../pages/Sessions.ts").then(({ SessionsPage }) => SessionsPage),
)
const SessionDetail = Component.lazy("SessionDetail", () =>
	import("../pages/SessionDetail.ts").then(({ SessionDetail }) => SessionDetail),
)
const NewSession = Component.lazy("NewSession", () =>
	import("../pages/NewSession.ts").then(({ NewSession }) => NewSession),
)
const NewAutomation = Component.lazy("NewAutomation", () =>
	import("../pages/NewAutomation.ts").then(({ NewAutomation }) => NewAutomation),
)
const MountAutomationDraft = Component.lazy("MountAutomationDraft", () =>
	import("../pages/MountAutomationDraft.ts").then(
		({ MountAutomationDraft }) => MountAutomationDraft,
	),
)
const Automation = Component.lazy("Automation", () =>
	import("../pages/Automation.ts").then(({ Automation }) => Automation),
)
const AutomationRun = Component.lazy("AutomationRun", () =>
	import("../pages/AutomationRun.ts").then(({ AutomationRun }) => AutomationRun),
)
const Catalog = Component.lazy("Catalog", () =>
	import("./NativeCatalog.ts").then(({ NativeCatalog }) => NativeCatalog),
)

const Integrations = Component.lazy("Integrations", () =>
	import("../pages/Integrations.ts").then(({ Integrations }) => Integrations),
)

const IntegrationCatalog = Component.lazy("IntegrationCatalog", () =>
	import("../pages/IntegrationCatalog.ts").then(({ IntegrationCatalog }) => IntegrationCatalog),
)

const Webhooks = Component.lazy("Webhooks", () =>
	import("../pages/Webhooks.ts").then(({ Webhooks }) => Webhooks),
)

const CreateResource = Component.lazy("CreateResource", () =>
	import("../pages/CreateResource.ts").then(({ CreateResource }) => CreateResource),
)

const Memory = Component.lazy("Memory", () =>
	import("../pages/Memory.ts").then(({ MemoryScreen }) => MemoryScreen),
)

const Vaults = Component.lazy("Vaults", () =>
	import("../pages/VaultsIndex.ts").then(({ VaultsIndex }) => VaultsIndex),
)

const VaultDetail = Component.lazy("VaultDetail", () =>
	import("../pages/VaultDetail.ts").then(({ VaultDetail }) => VaultDetail),
)

const FileLibrary = Component.lazy("FileLibrary", () =>
	import("../pages/FileLibrary.ts").then(({ FileLibrary }) => FileLibrary),
)
const NewArtifact = Component.lazy("NewArtifact", () =>
	import("../pages/NewArtifact.ts").then(({ NewArtifact }) => NewArtifact),
)

const ArtifactOutlet = Component.lazy("ArtifactOutlet", () =>
	import("../pages/Artifact.ts").then(({ ArtifactOutlet }) => ArtifactOutlet),
)

const AgentDetail = Component.lazy("AgentDetail", () =>
	import("../pages/Agent.ts").then(({ AgentPage }) => AgentPage),
)
const NewAgent = Component.lazy("NewAgent", () =>
	import("../pages/NewAgent.ts").then(({ NewAgent }) => NewAgent),
)

const EnvironmentDetail = Component.lazy("EnvironmentDetail", () =>
	import("../pages/Environment.ts").then(({ EnvironmentPage }) => EnvironmentPage),
)

const NewEnvironment = Component.lazy("NewEnvironment", () =>
	import("../pages/NewEnvironment.ts").then(({ NewEnvironment }) => NewEnvironment),
)

const Theme = Schema.Literals(["light", "dark"])
const SessionCheck = Schema.Struct({ visit: Schema.Int, signedIn: Schema.Boolean })
const NavigationToggle = Html.ref("Dashboard.navigationToggle", "button")
const DashboardMain = Html.ref("Dashboard.main", "main")

const DashboardMessage = UiSchema.TaggedEnum({
	ChangedRoute: { route: DashboardRoute },
	CheckedSession: { check: Schema.NullOr(SessionCheck) },
	ChangedOperation: {
		path: Schema.String,
		pending: Schema.Boolean,
		refresh: Schema.optionalKey(Schema.Boolean),
	},
	ClickedRetry: {},
	ClickedReload: {},
	ClickedSignOut: {},
	SucceededSignOut: {},
	FailedSignOut: { message: Schema.String },
	ClickedTheme: {},
	ToggledNavigation: {},
	ClosedNavigation: {},
	SelectedNavigation: { href: Schema.String },
})

class DashboardSession extends Query.Service<DashboardSession>()("dashboard/DashboardSession", {
	args: { visit: Schema.Int },
	success: SessionCheck,
	error: Schema.String,
	staleTime: 0,
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer(({ visit }) =>
		Effect.tryPromise({
			try: async () => ({ visit, signedIn: await signedIn() }),
			catch: errorMessage,
		}),
	)
}

class ReloadSession extends Command.Service<ReloadSession>()("dashboard/ReloadSession", {
	args: { visit: Schema.Int },
	invalidates: (args) => [DashboardSession.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

class ReloadPage extends Command.Service<ReloadPage>()("dashboard/ReloadPage", {}) {
	static readonly layer = this.toLayer(() => Effect.sync(() => location.reload()))
}

class EndSession extends Command.Service<EndSession>()("dashboard/EndSession", {
	args: { visit: Schema.Int },
	success: DashboardMessage,
	invalidates: (args) => [DashboardSession.entry(args)],
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({ try: signOut, catch: errorMessage }).pipe(
			Effect.match({
				onSuccess: () => DashboardMessage.SucceededSignOut(),
				onFailure: (message) => DashboardMessage.FailedSignOut({ message }),
			}),
		),
	)
}

class ApplyTheme extends Command.Service<ApplyTheme>()("dashboard/ApplyTheme", {
	args: { theme: Theme },
}) {
	static readonly layer = this.toLayer(({ theme }) =>
		Effect.sync(() => {
			const root = document.documentElement
			root.classList.remove("light", "dark")
			root.classList.add(theme)
			try {
				localStorage.setItem(STORAGE_KEY, theme)
			} catch {
				/* The current tab still uses the new theme. */
			}
		}),
	)
}

class ReturnToSignIn extends Command.Service<ReturnToSignIn>()("dashboard/ReturnToSignIn", {}) {
	static readonly layer = this.toLayer(
		Effect.map(Router.Router, (router) => () => {
			const { url, hash } = router.location()
			return router.navigate(hrefWith("/sign-in", signInSearch(url + hash)), {
				replace: true,
			})
		}),
	)
}

const sidebar = [
	{ href: "/sessions", title: "Sessions" },
	{ href: "/agents", title: "Agents" },
	{
		href: "/environments",
		title: "Environments",
	},
	{
		href: "/automations",
		title: "Automations",
	},
	{ href: "/files", title: "Files" },
	{ href: "/artifacts", title: "Artifacts" },
	{
		href: "/memory-stores",
		title: "Memory",
	},
	{ href: "/vaults", title: "Vaults" },
	{
		href: "/integrations",
		destination: hrefWith("/integrations", { view: "catalog" }),
		title: "Integrations",
	},
	{
		href: "/webhooks",
		title: "Webhooks",
	},
]

const sidebarGroups = [
	{ label: "Work", entries: sidebar.slice(0, 4) },
	{ label: "Resources", entries: sidebar.slice(4, 8) },
	{ label: "Connections", entries: sidebar.slice(8) },
]
const sectionFor = (path: string) =>
	sidebar.find(({ href }) => path === href || path.startsWith(`${href}/`))

const pageTitles: Partial<Record<DashboardRoute["_tag"], string>> = {
	SignIn: "Sign in",
	NewAutomation: "New automation",
	NotFound: "Page not found",
}
const dashboardTitle = (route: DashboardRoute) => {
	const page = pageTitles[route._tag] ?? sectionFor(DashboardRoute.printPath(route))?.title
	return page === undefined ? "Checkfu" : `${page} · Checkfu`
}

const styles = stylex.create({ logo: { height: 22, width: "auto", display: "block" } })
const icon = <M>(h: Html.H<M>, name: string) =>
	h.svg
		.attrs({
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: "currentColor",
			"stroke-width": "1.8",
			"stroke-linejoin": "round",
			"stroke-linecap": "round",
			"aria-hidden": "true",
			...sx(ui.icon),
		})
		.children(h.use.attr("href", navigationIcons + "#" + name))

const kindByRoute = {
	Agents: "agents",
	Environments: "environments",
	Automations: "automations",
	Artifacts: "artifacts",
	Memory: "memory-stores",
} as const satisfies Record<string, CatalogKind>

const readRouteNumber = (raw: string | undefined): number | undefined => {
	if (raw === undefined) {
		return undefined
	}
	try {
		const value: unknown = JSON.parse(raw)
		return typeof value === "number" ? value : undefined
	} catch {
		return undefined
	}
}

export const Dashboard = Html.component({
	name: "Dashboard",
	props: Schema.Struct({ route: DashboardRoute, theme: Theme }),
	model: Schema.Struct({
		route: DashboardRoute,
		theme: Theme,
		visit: Schema.Int,
		authorized: Schema.Boolean,
		operation: Schema.Literals(["idle", "pending", "checking"]),
		sessionEnded: Schema.Boolean,
		visitedArtifact: Schema.Boolean,
		signOutError: Schema.NullOr(Schema.String),
		navigationOpen: Schema.Boolean,
	}),
	message: DashboardMessage,
	restore: false,
	queries: {
		session: {
			query: DashboardSession,
			args: ({ model }) =>
				model.route._tag === "SignIn" || model.sessionEnded ? undefined : { visit: model.visit },
			dropPrevious: true,
			restore: false,
			onChange: (result) =>
				DashboardMessage.CheckedSession({
					check: AsyncResult.isSuccess(result) && !result.waiting ? result.value : null,
				}),
		},
	},
})
	.make({
		init: ({ props }) => ({
			route: props.route,
			theme: props.theme,
			visit: 0,
			authorized: false,
			operation: "idle",
			sessionEnded: false,
			visitedArtifact: props.route._tag === "ArtifactDetail",
			signOutError: null,
			navigationOpen: false,
		}),
		subscriptions: ({ model }) => [
			Router.subscription(DashboardRoute, model.route, (route) =>
				DashboardMessage.ChangedRoute({ route }),
			),
		],
		head: ({ model: { route } }) => [Head.title(dashboardTitle(route))],
		update: {
			ChangedRoute: ($, { route }) => {
				const samePath = DashboardRoute.printPath(route) === DashboardRoute.printPath($.model.route)
				return $.evolve({
					route,
					visit: samePath ? $.model.visit : $.model.visit + 1,
					sessionEnded: false,
					operation: samePath ? $.model.operation : "idle",
					visitedArtifact: $.model.visitedArtifact || route._tag === "ArtifactDetail",
					navigationOpen: false,
				})
			},
			CheckedSession: ($, { check }) => {
				if ($.model.route._tag === "SignIn" || check === null || check.visit !== $.model.visit) {
					return $.model
				}
				if (!check.signedIn) {
					if ($.model.operation === "pending") {
						return $.evolve({ authorized: false, visitedArtifact: false })
					}
					return $.evolve({
						authorized: false,
						operation: "idle",
						visitedArtifact: false,
					}).run(ReturnToSignIn.make())
				}
				const authorized = $.evolve({
					authorized: true,
					operation: $.model.operation === "checking" ? "idle" : $.model.operation,
				})
				return $.model.route._tag === "Home"
					? authorized.run(Navigate.make({ href: "/sessions", replace: true }))
					: authorized
			},
			ChangedOperation: ($, { path, pending, refresh }) => {
				if (DashboardRoute.printPath($.model.route) !== path) {
					return $.model
				}
				if (pending) {
					return $.evolve({
						operation: "pending",
						visit: refresh === true ? $.model.visit + 1 : $.model.visit,
					})
				}
				return $.evolve({
					operation: "checking",
					visit: $.model.visit + 1,
				})
			},
			ClickedRetry: ($) => $.run(ReloadSession.make({ visit: $.model.visit })),
			ClickedReload: ($) => $.run(ReloadPage.make()),
			ClickedSignOut: ($) =>
				$.evolve({ signOutError: null }).run(EndSession.make({ visit: $.model.visit })),
			SucceededSignOut: ($) =>
				$.evolve({
					authorized: false,
					operation: "idle",
					sessionEnded: true,
					visitedArtifact: false,
				}).run(Navigate.make({ href: "/sign-in", replace: true })),
			FailedSignOut: ($, { message }) => $.evolve({ signOutError: message }),
			ClickedTheme: ($) => {
				const theme = $.model.theme === "dark" ? "light" : "dark"
				return $.evolve({ theme }).run(ApplyTheme.make({ theme }))
			},
			ToggledNavigation: ($) => $.evolve({ navigationOpen: !$.model.navigationOpen }),
			ClosedNavigation: ($) =>
				$.evolve({ navigationOpen: false }).run(
					HtmlCommand.focus(NavigationToggle, () => Component.noop),
				),
			SelectedNavigation: ($, { href }) =>
				$.evolve({ navigationOpen: false }).run(
					Navigate.make({ href }),
					HtmlCommand.focus(DashboardMain, () => Component.noop),
				),
		},
		view: (
			h,
			{
				route,
				theme,
				visit,
				authorized,
				operation,
				sessionEnded,
				signOutError,
				visitedArtifact,
				navigationOpen,
			},
		) => {
			const fallback = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
				AsyncResult.isFailure(result)
					? Callout(h, "error", [
							"Could not load this page. ",
							Button(h, { variant: "outline", size: "sm" })
								.on("click", DashboardMessage.ClickedReload())
								.children("Reload page"),
						])
					: h.p.attr("role", "status").children("Loading…")
			if (route._tag === "SignIn") {
				const redirect = returnTo(route.search.redirect)
				return SignIn(h, { props: redirect === undefined ? {} : { redirect }, fallback })
			}
			const session = h.queries.session
			const check = Option.getOrUndefined(AsyncResult.value(session))
			const access = check?.visit === visit ? check.signedIn : undefined
			const ready = access === true
			const keepContent = operation !== "idle"
			const sessionStatus = () => {
				const error = Option.getOrUndefined(AsyncResult.error(session))
				return error === undefined
					? h.p.attr("role", "status").children("Checking session…")
					: Callout(h, "error", [
							error,
							" ",
							Button(h, { variant: "outline", size: "sm" })
								.on("click", DashboardMessage.ClickedRetry())
								.children("Try again"),
						])
			}
			if (
				sessionEnded ||
				(!keepContent && (access === false || (!authorized && !ready))) ||
				route._tag === "Home"
			) {
				return h.main.attrs(sx(shellStyles.main)).children(sessionStatus())
			}
			const active = DashboardRoute.printPath(route)
			const currentSection = sectionFor(active)?.href
			const ChangedOperation = (operation: {
				readonly pending: boolean
				readonly refresh?: boolean
			}) => DashboardMessage.ChangedOperation({ path: active, ...operation })
			const nextTheme = theme === "dark" ? "light" : "dark"
			const content = () => {
				switch (route._tag) {
					case "Integrations": {
						const { view, category, q, setup, ...destination } = route.search
						return view === "catalog"
							? IntegrationCatalog(h, { props: { category, q, setup }, fallback })
							: Integrations(h, {
									key: JSON.stringify([destination.source, destination.automation]),
									props: destination,
									fallback,
								})
					}
					case "Webhooks":
						return Webhooks(h, {
							key: "directory",
							props: { _tag: "Directory", signedOut: !ready },
							onEmit: { ChangedOperation },
							fallback,
						})
					case "Webhook":
						return Webhooks(h, {
							key: route.params.endpoint,
							props: { _tag: "Endpoint", ...route.params, signedOut: !ready },
							onEmit: { ChangedOperation },
							fallback,
						})
					case "WebhookDelivery":
						return Webhooks(h, {
							key: `${route.params.endpoint}/${route.params.delivery}`,
							props: { _tag: "Delivery", ...route.params },
							fallback,
						})
					case "Files":
						return FileLibrary(h, {
							props: route.search,
							onEmit: { ChangedUpload: ChangedOperation },
							fallback,
						})
					case "NewArtifact":
						return NewArtifact(h, { key: route.search.file ?? "", props: route.search, fallback })
					case "ArtifactDetail":
						return null
					case "NewAgent":
						return NewAgent(h, {
							props: route.search,
							onEmit: { ChangedCreate: ChangedOperation },
							fallback,
						})
					case "AgentDetail": {
						const { version: rawVersion, view, connection, ...sessions } = route.search
						const version = readRouteNumber(rawVersion)
						if (
							rawVersion !== undefined &&
							(version === undefined || !Number.isSafeInteger(version) || version < 1)
						) {
							return Callout(h, "error", ["Agent version must be a positive integer."])
						}
						return AgentDetail(h, {
							key: JSON.stringify([route.params.id, version, connection]),
							props: {
								id: route.params.id,
								...(version === undefined ? {} : { version }),
								...(view === "sessions" ? { sessions } : {}),
								...(connection === undefined ? {} : { connection }),
							},
							fallback,
						})
					}
					case "Environment":
						return EnvironmentDetail(h, {
							key: route.params.id,
							props: route.params,
							onEmit: {
								ChangedEdit: ChangedOperation,
								RenewedSession: () => DashboardMessage.ClickedRetry(),
							},
							fallback,
						})
					case "NewEnvironment":
						return NewEnvironment(h, {
							props: { signedOut: access === false },
							onEmit: {
								ChangedCreate: ChangedOperation,
								Created: () => undefined,
								Cancelled: () => undefined,
							},
							fallback,
						})
					case "Vaults": {
						const { page, ...search } = route.search
						return Vaults(h, { props: page === undefined ? search : { ...search, page }, fallback })
					}
					case "VaultDetail":
						return VaultDetail(h, {
							key: JSON.stringify([
								route.params.vaultId,
								route.search.connector,
								route.search.server,
							]),
							props: { ...route.params, ...route.search },
							fallback,
						})
					case "NewVault":
						return CreateResource(h, {
							key: "vaults",
							props: { kind: "vaults", ...route.search },
							onEmit: { ChangedCreate: ChangedOperation },
							fallback,
						})
					case "NewMemoryStore":
						return CreateResource(h, {
							key: "memory-stores",
							props: { kind: "memory-stores" },
							onEmit: { ChangedCreate: ChangedOperation },
							fallback,
						})
					case "MemoryStore":
					case "MemoryEntry":
						return Memory(h, {
							key: DashboardRoute.printPath(route),
							props: { ...route.params, ...route.search },
							fallback,
						})
					case "NewSession":
						return NewSession(h, { key: route.search.from_session, props: route.search, fallback })
					case "NewAutomation": {
						const { from_session, source, environment: _environment, ...mountSetup } = route.search
						if (Object.keys(mountSetup).length > 0) {
							return MountAutomationDraft(h, {
								key: JSON.stringify(route.search),
								props: {
									...mountSetup,
									hasOtherSource: !!from_session || source !== undefined,
								},
								fallback,
							})
						}
						return NewAutomation(h, {
							key: JSON.stringify(route.search),
							props: route.search,
							fallback,
						})
					}
					case "Automation":
						return Automation(h, {
							key: route.params.id,
							props: { ...route.params, ...route.search },
							fallback,
						})
					case "AutomationRun":
						return AutomationRun(h, { props: { ...route.params, ...route.search }, fallback })
					case "SessionDetail":
						return SessionDetail(h, {
							key: route.params.sessionId,
							props: {
								...route.params,
								...route.search,
								details: route.search.details === "true",
							},
							fallback,
						})
					case "Sessions":
						return Sessions(h, { props: route.search, fallback })
					case "NotFound":
						return h.div.children(
							h.h1.attrs(sx(ui.label)).children("Page not found"),
							h.p.attrs(sx(ui.hint)).children("Check the address or open Sessions."),
							h.a.attrs({ href: "/sessions", ...sx(ui.underlined) }).children("Sessions"),
						)
					default: {
						const { page, ...search } = route.search
						return Catalog(h, {
							key: route._tag,
							props: {
								kind: kindByRoute[route._tag],
								...search,
								...(page === undefined ? {} : { page }),
							},
							fallback,
						})
					}
				}
			}
			return h.div.attrs(sx(shellStyles.root)).children(
				h.a.attrs({ href: "#dashboard-main", ...sx(shellStyles.skip) }).children("Skip to content"),
				h.aside
					.attrs(sx(shellStyles.sidebar))
					.on("keydown", ({ key }) =>
						navigationOpen && key === "Escape" ? DashboardMessage.ClosedNavigation() : undefined,
					)
					.children(
						h.div.attrs(sx(shellStyles.brand)).children(
							h.a
								.attrs({ href: "/sessions", "aria-label": "Checkfu home" })
								.children(Logo(h, styles.logo)),
							Button(h, { size: "sm", variant: "outline", style: shellStyles.navigationToggle })
								.ref(NavigationToggle)
								.attrs({
									"aria-controls": "dashboard-navigation",
									"aria-expanded": String(navigationOpen),
								})
								.on("click", DashboardMessage.ToggledNavigation())
								.children("Menu"),
						),
						h.nav
							.attrs({
								id: "dashboard-navigation",
								"aria-label": "Main",
								...sx(shellStyles.nav, navigationOpen && shellStyles.navOpen),
							})
							.children(
								sidebarGroups.map(({ label, entries }) =>
									h.div
										.key(label)
										.attrs({ role: "group", "aria-label": label, ...sx(shellStyles.group) })
										.children(
											h.span
												.attrs({ "aria-hidden": "true", ...sx(shellStyles.groupLabel) })
												.children(label),
											entries.map(({ href, destination, title }) => {
												const current = currentSection === href
												const target = destination ?? href
												return h.a
													.key(href)
													.attrs({
														href: target,
														"aria-current": current ? "page" : undefined,
														...sx(shellStyles.link, current && shellStyles.current),
													})
													.on(
														"click",
														(event) =>
															navigationOpen && followsLink(event)
																? DashboardMessage.SelectedNavigation({ href: target })
																: undefined,
														{ preventDefault: true },
													)
													.children(icon(h, href.slice(1)), title)
											}),
										),
								),
							),
						h.div.attrs(sx(shellStyles.footer)).children(
							Button(h, { variant: "ghost", size: "icon-sm" })
								.attr("aria-label", `Switch to ${nextTheme} theme`)
								.on("click", DashboardMessage.ClickedTheme())
								.children(icon(h, theme === "dark" ? "sun" : "moon")),
							Button(h, { variant: "ghost", size: "icon-sm" })
								.attr("aria-label", "Sign out")
								.disabled(h.isRunning(EndSession))
								.on("click", DashboardMessage.ClickedSignOut())
								.children(icon(h, "sign-out")),
						),
					),
				h.main
					.ref(DashboardMain)
					.attrs({ id: "dashboard-main", tabindex: "-1", ...sx(shellStyles.main) })
					.children(
						signOutError === null ? null : Callout(h, "error", [signOutError]),
						(!ready && !keepContent) || AsyncResult.isFailure(session) ? sessionStatus() : null,
						ready || keepContent ? content() : null,
						visitedArtifact
							? ArtifactOutlet(h, {
									key: "artifact-outlet",
									props: {
										location:
											ready && route._tag === "ArtifactDetail"
												? {
														id: route.params.id,
														...artifactSearch({
															version: readRouteNumber(route.search.version),
															path: route.search.path,
														}),
													}
												: null,
									},
									...(route._tag === "ArtifactDetail" ? { fallback } : {}),
								})
							: null,
					),
			)
		},
	})
	.pipe(
		Component.provide([
			DashboardSession.layer,
			ReloadSession.layer,
			ReloadPage.layer,
			EndSession.layer,
			ApplyTheme.layer,
			ReturnToSignIn.layer,
		]),
	)
