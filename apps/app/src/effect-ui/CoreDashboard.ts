import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component } from "effect/ui"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { AsyncResult } from "effect/reactivity"
import navigationIcons from "../dashboard-navigation.svg?no-inline"
import type { CatalogKind } from "../pages/Catalog.ts"
import { hrefWith } from "./Navigation.ts"
import { DashboardRoute } from "./routes.ts"
import type { CoreRoute } from "./routes.ts"

const WorkspaceTransition = Component.lazy("WorkspaceTransition", () =>
	import("./WorkspaceSwitcher.ts").then(({ WorkspaceTransition }) => WorkspaceTransition),
)
// The chunks of the screens the sidebar opens. A visit waits for its chunk behind the page's fallback,
// so they are asked for before the visit: when the shell has drawn, and when a link is about to be used.
export const screenModules = {
	sessions: () => import("../pages/Sessions.ts"),
	runs: () => import("../pages/Runs.ts"),
	issues: () => import("../pages/Issues.ts"),
	evals: () => import("../pages/Evals.ts"),
	catalog: () => import("./NativeCatalog.ts"),
	files: () => import("../pages/FileLibrary.ts"),
	vaults: () => import("../pages/VaultsIndex.ts"),
	integrationCatalog: () => import("../pages/IntegrationCatalog.ts"),
	apiKeys: () => import("../pages/ApiKeys.ts"),
	budgets: () => import("../pages/Budgets.ts"),
	usage: () => import("../pages/Usage.ts"),
	signIns: () => import("../pages/SignIns.ts"),
	members: () => import("../pages/Members.ts"),
	traces: () => import("../pages/Traces.ts"),
	webhooks: () => import("../pages/Webhooks.ts"),
}
const Sessions = Component.lazy("Sessions", () =>
	screenModules.sessions().then(({ SessionsPage }) => SessionsPage),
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
const Automation = Component.lazy("AutomationPage", () =>
	import("../pages/AutomationPage.ts").then(({ AutomationPage }) => AutomationPage),
)
const Runs = Component.lazy("Runs", () => screenModules.runs().then(({ Runs }) => Runs))
const Issues = Component.lazy("Issues", () => screenModules.issues().then(({ Issues }) => Issues))
const WorkspaceWorkflowRuns = Component.lazy("WorkspaceWorkflowRuns", () =>
	import("../pages/WorkspaceWorkflowRuns.ts").then(
		({ WorkspaceWorkflowRuns }) => WorkspaceWorkflowRuns,
	),
)
const WorkflowApprovals = Component.lazy("WorkflowApprovals", () =>
	import("../pages/WorkflowApprovals.ts").then(({ WorkflowApprovals }) => WorkflowApprovals),
)
const AutomationRun = Component.lazy("AutomationRun", () =>
	import("../pages/AutomationRun.ts").then(({ AutomationRun }) => AutomationRun),
)
const Evals = Component.lazy("Evals", () => screenModules.evals().then(({ Evals }) => Evals))
const Catalog = Component.lazy("Catalog", () =>
	screenModules.catalog().then(({ NativeCatalog }) => NativeCatalog),
)
const Integrations = Component.lazy("Integrations", () =>
	import("../pages/Integrations.ts").then(({ Integrations }) => Integrations),
)
const IntegrationCatalog = Component.lazy("IntegrationCatalog", () =>
	screenModules.integrationCatalog().then(({ IntegrationCatalog }) => IntegrationCatalog),
)
const SignIns = Component.lazy("SignIns", () =>
	screenModules.signIns().then(({ SignIns }) => SignIns),
)
const Members = Component.lazy("Members", () =>
	screenModules.members().then(({ Members }) => Members),
)
const Traces = Component.lazy("Traces", () => screenModules.traces().then(({ Traces }) => Traces))
const Webhooks = Component.lazy("Webhooks", () =>
	screenModules.webhooks().then(({ Webhooks }) => Webhooks),
)
const ApiKeys = Component.lazy("ApiKeys", () =>
	screenModules.apiKeys().then(({ ApiKeys }) => ApiKeys),
)
const Budgets = Component.lazy("Budgets", () =>
	screenModules.budgets().then(({ Budgets }) => Budgets),
)
const Usage = Component.lazy("Usage", () => screenModules.usage().then(({ Usage }) => Usage))
const CreateResource = Component.lazy("CreateResource", () =>
	import("../pages/CreateResource.ts").then(({ CreateResource }) => CreateResource),
)
const Memory = Component.lazy("Memory", () =>
	import("../pages/Memory.ts").then(({ MemoryScreen }) => MemoryScreen),
)
const Vaults = Component.lazy("Vaults", () =>
	screenModules.vaults().then(({ VaultsIndex }) => VaultsIndex),
)
const VaultDetail = Component.lazy("VaultDetail", () =>
	import("../pages/VaultDetail.ts").then(({ VaultDetail }) => VaultDetail),
)
const FileLibrary = Component.lazy("FileLibrary", () =>
	screenModules.files().then(({ FileLibrary }) => FileLibrary),
)
const NewArtifact = Component.lazy("NewArtifact", () =>
	import("../pages/NewArtifact.ts").then(({ NewArtifact }) => NewArtifact),
)
const NewSkill = Component.lazy("NewSkill", () =>
	import("../pages/NewSkill.ts").then(({ NewSkill }) => NewSkill),
)
export const CoreArtifactOutlet = Component.lazy("ArtifactOutlet", () =>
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

export interface SidebarEntry {
	readonly href: string
	readonly destination?: string
	readonly title: string
	readonly icon?: string
}

export interface SidebarGroup {
	readonly label: string
	readonly entries: ReadonlyArray<SidebarEntry>
}

export const coreSidebarGroups: ReadonlyArray<SidebarGroup> = [
	{
		label: "Work",
		entries: [
			{ href: "/sessions", title: "Sessions" },
			{ href: "/agents", title: "Agents" },
			{ href: "/environments", title: "Environments" },
			{ href: "/automations", title: "Automations" },
			{ href: "/runs", title: "Runs" },
			{ href: "/issues", title: "Issues" },
			{ href: "/evals", title: "Evals" },
		],
	},
	{
		label: "Resources",
		entries: [
			{ href: "/files", title: "Files" },
			{ href: "/artifacts", title: "Artifacts" },
			{ href: "/memory-stores", title: "Memory" },
			{ href: "/vaults", title: "Vaults" },
		],
	},
	{
		label: "Connections",
		entries: [
			{
				href: "/integrations",
				destination: hrefWith("/integrations", { view: "catalog" }),
				title: "Integrations",
			},
			{ href: "/api-keys", title: "API keys" },
			{ href: "/browser-sessions", title: "Sign-ins" },
			{ href: "/members", title: "Members" },
			{ href: "/traces", title: "Traces" },
			{ href: "/webhooks", title: "Webhooks" },
		],
	},
	{
		label: "Workspace",
		entries: [
			{ href: "/budgets", title: "Budgets" },
			{ href: "/usage", title: "Usage" },
		],
	},
]

const sidebar = coreSidebarGroups.flatMap(({ entries }) => entries)

export const coreSectionFor = (path: string): SidebarEntry | undefined =>
	sidebar.find(({ href }) => path === href || path.startsWith(`${href}/`))

const pageTitles: Partial<Record<CoreRoute["_tag"], string>> = {
	NewSession: "New session",
	NewAgent: "New agent",
	NewEnvironment: "New environment",
	NewAutomation: "New automation",
	NewArtifact: "New artifact",
	NewSkill: "New skill",
	NewMemoryStore: "New memory store",
	NewVault: "New vault",
	WorkflowApprovals: "Workflow approvals",
	WorkspaceWorkflowRuns: "Workflow runs",
}

export const corePageTitle = (route: CoreRoute): string | undefined =>
	pageTitles[route._tag] ?? coreSectionFor(DashboardRoute.printPath(route))?.title

export const navigationIcon = <M>(h: Html.H<M>, name: string) =>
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

export const coreArtifactLocation = (route: CoreRoute) =>
	route._tag === "ArtifactDetail" ? route : null

export const renderCoreRoute = <M>(
	h: Html.H<M>,
	route: CoreRoute,
	fallback: (result: AsyncResult.AsyncResult<unknown, unknown>) => View.Content<M>,
	signedOut: boolean,
	accessDenied: boolean,
	onChangedOperation: (operation: { readonly pending: boolean; readonly refresh?: boolean }) => M,
) => {
	const editorEvents = { ChangedEdit: onChangedOperation }
	switch (route._tag) {
		case "SwitchWorkspace":
			return WorkspaceTransition(h, { props: {}, fallback })
		case "Integrations": {
			if (route.search.view === "catalog") {
				return IntegrationCatalog(h, { props: route.search, fallback })
			}
			const { source, automation } = route.search
			return Integrations(h, {
				key: JSON.stringify([source, automation]),
				props: route.search,
				fallback,
			})
		}
		case "ApiKeys":
			return ApiKeys(h, { props: route.search, fallback })
		case "Budgets":
			return Budgets(h, { props: {}, fallback })
		case "Usage":
			return Usage(h, { props: route.search, fallback })
		case "SignIns":
			return SignIns(h, { props: {}, fallback })
		case "Members":
			return Members(h, { props: {}, fallback })
		case "Traces":
			return Traces(h, { props: {}, fallback })
		case "Webhooks":
			return Webhooks(h, {
				key: "directory",
				props: { _tag: "Directory", signedOut },
				onEmit: { ChangedOperation: onChangedOperation },
				fallback,
			})
		case "Webhook":
			return Webhooks(h, {
				key: route.params.endpoint,
				props: { _tag: "Endpoint", ...route.params, signedOut },
				onEmit: { ChangedOperation: onChangedOperation },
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
				onEmit: { ChangedUpload: onChangedOperation },
				fallback,
			})
		case "NewArtifact":
			return NewArtifact(h, { key: route.search.file ?? "", props: route.search, fallback })
		case "NewSkill":
			return NewSkill(h, { fallback })
		case "ArtifactDetail":
			return null
		case "NewAgent":
			return NewAgent(h, {
				props: route.search,
				onEmit: { ChangedCreate: onChangedOperation },
				fallback,
			})
		case "AgentDetail":
			return AgentDetail(h, {
				props: route,
				onEmit: editorEvents,
				fallback,
			})
		case "Environment":
			return EnvironmentDetail(h, {
				key: route.params.id,
				props: { ...route.params, ...route.search },
				onEmit: editorEvents,
				fallback,
			})
		case "NewEnvironment":
			return NewEnvironment(h, {
				props: { signedOut: accessDenied },
				onEmit: {
					ChangedCreate: onChangedOperation,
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
				key: JSON.stringify([route.params.vaultId, route.search]),
				props: { ...route.params, ...route.search },
				fallback,
			})
		case "NewVault":
			return CreateResource(h, {
				key: "vaults",
				props: { kind: "vaults", ...route.search },
				onEmit: { ChangedCreate: onChangedOperation },
				fallback,
			})
		case "NewMemoryStore":
			return CreateResource(h, {
				key: "memory-stores",
				props: { kind: "memory-stores" },
				onEmit: { ChangedCreate: onChangedOperation },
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
			const {
				from_session,
				source,
				poll_source,
				environment: _environment,
				mode: _mode,
				...mountSetup
			} = route.search
			if (Object.keys(mountSetup).length > 0) {
				return MountAutomationDraft(h, {
					key: JSON.stringify(route.search),
					props: {
						...mountSetup,
						hasOtherSource: !!from_session || source !== undefined || poll_source !== undefined,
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
			return Automation(h, { key: route.params.id, props: route, fallback })
		case "Runs":
			return Runs(h, { props: route.search, fallback })
		case "Issues":
			return Issues(h, { props: route.search, fallback })
		case "WorkspaceWorkflowRuns":
			return WorkspaceWorkflowRuns(h, { props: route.search, fallback })
		case "WorkflowApprovals":
			return WorkflowApprovals(h, { fallback })
		case "Evals":
			return Evals(h, { key: "sets", props: { _tag: "Sets" }, fallback })
		case "EvalSet":
			return Evals(h, {
				key: route.params.id,
				props: { _tag: "Set", id: route.params.id },
				fallback,
			})
		case "EvalRun":
			return Evals(h, {
				key: `${route.params.run}/${route.search.with ?? ""}`,
				props: { _tag: "Run", ...route.params, with: route.search.with ?? null },
				fallback,
			})
		case "AutomationRun":
			return AutomationRun(h, {
				key: JSON.stringify(route.params),
				props: { ...route.params, ...route.search },
				fallback,
			})
		case "SessionDetail":
			return SessionDetail(h, {
				key: route.params.sessionId,
				props: { ...route.params, ...route.search },
				fallback,
			})
		case "Sessions":
			return Sessions(h, { props: route.search, fallback })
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
