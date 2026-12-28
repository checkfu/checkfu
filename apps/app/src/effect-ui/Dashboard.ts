import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { Logo } from "./Logo.ts"
import { AppFrame } from "@checkfu/ui/app-frame"
import { shellStyles } from "@checkfu/ui/shell-styles"
import { sx } from "@checkfu/ui/sx"
import { STORAGE_KEY } from "@checkfu/ui/theme-script"
import { Command, Component, Head, Mount, Query, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { errorMessage } from "../api.ts"
import { signedIn } from "../session-early.ts"
import { returnTo, signInSearch } from "../return-to.ts"
import {
	CoreArtifactOutlet,
	coreArtifactLocation,
	corePageTitle,
	coreSectionFor,
	coreSidebarGroups,
	navigationIcon,
	renderCoreRoute,
} from "./CoreDashboard.ts"
import {
	draftGuard,
	DraftQuestion,
	followsLink,
	hrefWith,
	Navigate,
	watchDrafts,
} from "./Navigation.ts"
import { DashboardRoute } from "./routes.ts"

const SignIn = Component.lazy("SignIn", () =>
	import("../pages/SignIn.ts").then((module) => module.SignIn),
)
const WorkspaceSwitcher = Component.lazy("WorkspaceSwitcher", () =>
	import("./WorkspaceSwitcher.ts").then((module) => module.WorkspaceSwitcher),
)
const RoleNote = Component.lazy("RoleNote", () =>
	import("./RoleNote.ts").then((module) => module.RoleNote),
)

const ScreenPreloader = Component.lazy("ScreenPreloader", () =>
	import("./ScreenPreloader.ts").then((module) => module.ScreenPreloader),
)

const DashboardPageFinder = Component.lazy("DashboardPageFinder", () =>
	import("./DashboardPageFinder.ts").then((module) => module.DashboardPageFinder),
)

/**
 * Keeps the focus near a control that goes away, and in the page when another one opens.
 * Back and Forward return to the place where a page was left.
 */
const KeepFocus = Mount.make(
	"dashboard/KeepFocus",
	{ args: { page: Schema.String } },
	(main: HTMLElement, drawn, changes) =>
		Effect.gen(function* () {
			const rules = yield* Effect.promise(() =>
				Promise.all([import("./KeepFocus.ts"), import("./KeepScroll.ts")]).catch(() => null),
			)
			if (rules !== null) {
				const [{ keepFocus }, { keepScroll }] = rules
				yield* Effect.acquireUseRelease(
					Effect.sync(() => ({ ...keepFocus(main), stopScroll: keepScroll(main) })),
					// The stream begins with the latest page, which is another one when it opened before the rules loaded.
					({ arrive }) =>
						Stream.runForEach(
							Stream.dropWhile(changes, ({ page }) => page === drawn.page),
							() => Effect.sync(arrive),
						),
					({ stop, stopScroll }) =>
						Effect.sync(() => {
							stop()
							stopScroll()
						}),
				)
			}
			return Component.noop
		}),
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
	ChangedDraft: { held: Schema.Boolean, question: Schema.NullOr(DraftQuestion) },
	ClickedRetry: {},
	ClickedReload: {},
	ClickedSkipLink: {},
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
		Effect.tryPromise({
			try: async () => (await import("../auth-actions.ts")).signOut(),
			catch: errorMessage,
		}).pipe(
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

const dashboardTitle = (route: DashboardRoute) => {
	if (route._tag === "Home") {
		return "Checkfu"
	}
	const page =
		route._tag === "SignIn"
			? "Sign in"
			: route._tag === "NotFound"
				? "Page not found"
				: corePageTitle(route)
	return page === undefined ? "Checkfu" : `${page} · Checkfu`
}

const styles = stylex.create({
	logo: { height: 18, width: "auto", display: "block" },
	// The workspace switcher's trigger is a small button, 28 high: its place until it is drawn.
	workspaceSlot: { minHeight: 28 },
})

export const Dashboard = Html.component({
	name: "Dashboard",
	props: Schema.Struct({ route: DashboardRoute, theme: Theme }),
	model: Schema.Struct({
		route: DashboardRoute,
		theme: Theme,
		visit: Schema.Int,
		authorized: Schema.Boolean,
		operation: Schema.Literals(["idle", "pending", "checking"]),
		drafting: Schema.Boolean,
		draftQuestion: Schema.NullOr(DraftQuestion),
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
			drafting: false,
			draftQuestion: null,
			sessionEnded: false,
			visitedArtifact: props.route._tag === "ArtifactDetail",
			signOutError: null,
			navigationOpen: false,
		}),
		subscriptions: ({ model }) => [
			Router.subscription(DashboardRoute, model.route, (route) =>
				DashboardMessage.ChangedRoute({ route }),
			),
			watchDrafts((drafts) => DashboardMessage.ChangedDraft(drafts)),
		],
		head: ({ model: { route } }) => [Head.title(dashboardTitle(route))],
		update: {
			ChangedRoute: ($, { route }) => {
				const samePath = DashboardRoute.printPath(route) === DashboardRoute.printPath($.model.route)
				// A page is not shown before the session is confirmed for it: every move to another page
				// checks the session again, with the page concealed and the shell kept.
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
					// A page with a draft stays and asks for the sign-in itself.
					if ($.model.operation === "pending" || $.model.drafting) {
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
			ChangedDraft: ($, { held, question }) =>
				held || $.model.authorized
					? $.evolve({ drafting: held, draftQuestion: question })
					: $.evolve({
							drafting: held,
							draftQuestion: question,
							operation: "checking",
							visit: $.model.visit + 1,
						}),
			ClickedRetry: ($) => $.run(ReloadSession.make({ visit: $.model.visit })),
			ClickedReload: ($) => $.run(ReloadPage.make()),
			ClickedSkipLink: ($) =>
				$.evolve({ navigationOpen: false }).run(
					HtmlCommand.focus(DashboardMain, () => Component.noop),
				),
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
				drafting,
				draftQuestion,
				sessionEnded,
				signOutError,
				visitedArtifact,
				navigationOpen,
			},
		) => {
			// A page's code is on the way: the shape of a page, not a word (see `.page-skeleton` in styles.css).
			const skeleton = () => h.div.attrs({ role: "status", class: "page-skeleton" })
			const fallback = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
				AsyncResult.isFailure(result)
					? Callout(h, "error", [
							"Could not load this page. ",
							Button(h, { variant: "outline", size: "sm" })
								.on("click", DashboardMessage.ClickedReload())
								.children("Reload page"),
						])
					: skeleton()
			if (route._tag === "SignIn") {
				const redirect = returnTo(route.search.redirect)
				return SignIn(h, {
					props: redirect === undefined ? {} : { redirect },
					fallback,
				})
			}
			const session = h.queries.session
			const check = Option.getOrUndefined(AsyncResult.value(session))
			const access = check?.visit === visit ? check.signedIn : undefined
			const ready = access === true
			const keepContent = operation !== "idle" || drafting
			const sessionStatus = () => {
				const error = Option.getOrUndefined(AsyncResult.error(session))
				return error === undefined
					? skeleton().children(h.span.attrs({ class: "sr-only" }).children("Checking session…"))
					: Callout(h, "error", [
							error,
							" ",
							Button(h, { variant: "outline", size: "sm" })
								.on("click", DashboardMessage.ClickedRetry())
								.children("Try again"),
						])
			}
			if (sessionEnded) {
				return h.main.attrs(sx(shellStyles.main)).children(sessionStatus())
			}
			// Until the session is known the shell is drawn anyway, with the shape of a page in its place.
			const waiting = route._tag === "Home" || (!ready && !keepContent)
			const active = DashboardRoute.printPath(route)
			const currentSection = coreSectionFor(active)?.href
			const ChangedOperation = (operation: {
				readonly pending: boolean
				readonly refresh?: boolean
			}) => DashboardMessage.ChangedOperation({ path: active, ...operation })
			const nextTheme = theme === "dark" ? "light" : "dark"
			const content = () =>
				route._tag === "NotFound"
					? h.div.children(
							h.h1.attrs(sx(ui.label)).children("Page not found"),
							h.p.attrs(sx(ui.hint)).children("Check the address or open Sessions."),
							h.a.attrs({ href: "/sessions", ...sx(ui.underlined) }).children("Sessions"),
						)
					: route._tag === "Home"
						? null
						: renderCoreRoute(h, route, fallback, !ready, access === false, ChangedOperation)
			return AppFrame(
				h,
				h.a
					.attrs({ href: "#dashboard-main", ...sx(shellStyles.skip) })
					.on(
						"click",
						(event) => (followsLink(event) ? DashboardMessage.ClickedSkipLink() : undefined),
						{ preventDefault: true },
					)
					.children("Skip to content"),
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
							DashboardPageFinder(h, {
								props: {},
								onEmit: {
									Selected: ({ href }) => DashboardMessage.SelectedNavigation({ href }),
								},
							}),
							Button(h, { size: "sm", variant: "outline", style: shellStyles.navigationToggle })
								.ref(NavigationToggle)
								.attrs({
									"aria-controls": "dashboard-navigation",
									"aria-expanded": navigationOpen ? "true" : "false",
								})
								.on("click", DashboardMessage.ToggledNavigation())
								.children("Menu"),
						),
						h.div
							.attr("data-workspace-slot", "")
							.attrs(
								sx(
									shellStyles.workspace,
									navigationOpen && shellStyles.workspaceOpen,
									styles.workspaceSlot,
								),
							)
							.children(
								authorized || ready
									? WorkspaceSwitcher(h, { key: "workspace-switcher", props: {} })
									: null,
							),
						h.nav
							.attrs({
								id: "dashboard-navigation",
								"aria-label": "Main",
								...sx(shellStyles.nav, navigationOpen && shellStyles.navOpen),
							})
							.children(
								authorized || ready ? RoleNote(h, { key: "role-note", props: { visit } }) : null,
								coreSidebarGroups.map(({ label, entries }) =>
									h.div
										.key(label)
										.attrs({ role: "group", "aria-label": label, ...sx(shellStyles.group) })
										.children(
											h.span
												.attrs({ "aria-hidden": "true", ...sx(shellStyles.groupLabel) })
												.children(label),
											entries.map(({ href, destination, title, icon: iconName }) => {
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
															followsLink(event)
																? DashboardMessage.SelectedNavigation({ href: target })
																: undefined,
														{ preventDefault: true },
													)
													.children(navigationIcon(h, iconName ?? href.slice(1)), title)
											}),
										),
								),
							),
						h.div.attrs(sx(shellStyles.footer)).children(
							Button(h, { variant: "ghost", size: "icon-sm" })
								.attr("aria-label", `Switch to ${nextTheme} theme`)
								.on("click", DashboardMessage.ClickedTheme())
								.children(navigationIcon(h, theme === "dark" ? "sun" : "moon")),
							Button(h, { variant: "ghost", size: "icon-sm" })
								.attr("aria-label", "Sign out")
								.disabled(h.isRunning(EndSession))
								.on("click", DashboardMessage.ClickedSignOut())
								.children(navigationIcon(h, "sign-out")),
						),
					),
				h.main
					.ref(DashboardMain)
					.attrs({ id: "dashboard-main", tabindex: "-1", ...sx(shellStyles.main) })
					.onMount(KeepFocus({ page: active.replace(/\?.*$/u, "") }))
					.children(
						signOutError === null ? null : Callout(h, "error", [signOutError]),
						draftQuestion === null
							? null
							: (draftGuard.part?.(h, { props: draftQuestion }) ?? null),
						// Warms the chunks of the screens the sidebar opens.
						authorized ? ScreenPreloader(h, { props: {} }) : null,
						waiting || AsyncResult.isFailure(session) ? sessionStatus() : null,
						!waiting && (ready || keepContent) ? content() : null,
						visitedArtifact
							? CoreArtifactOutlet(h, {
									key: "artifact-outlet",
									props: {
										location:
											ready && route._tag !== "NotFound" && route._tag !== "Home"
												? coreArtifactLocation(route)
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
