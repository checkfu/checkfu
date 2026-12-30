import { ReadRole, mayWrite, RetryRole, accessFailure } from "../effect-ui/WorkspaceRole.ts"
import { Chip, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, ButtonLink, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Head, Mount, Router, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { automationZone, firingLabel } from "../automation-firing-label.ts"
import { automationLinks } from "../automation-catalog-navigation.ts"
import { readRunHistoryFilter } from "../automation-run-filter.ts"
import {
	runSessionStopIssue,
	missingValues,
	runResult,
	runSourceLabel,
} from "../automation-run-label.ts"
import {
	automationRunHistoryAnchor,
	automationRunPath,
	workspaceRunHistoryOrigin,
	automationRunStepAnchor,
	readAutomationRunNumber,
	childRunPath,
} from "../automation-run-path.ts"
import { approvalDeadline } from "../effect-ui/ApprovalDeadline.ts"
import { focusIsFree } from "../effect-ui/FocusOnMount.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { AutomationRunsChanged } from "../effect-ui/AutomationCache.ts"
import { GetAutomation, GetAutomationRun } from "../effect-ui/AutomationReads.ts"
import type { AutomationRunRow } from "../effect-ui/AutomationReads.ts"
import {
	ReadFirstTurnError,
	ReadRunSessionStatus,
	ReadRunToolOutcome,
	ReloadRunToolOutcome,
	RunSessionActivity,
	runSessionActivityOf,
} from "../effect-ui/AutomationRunSessionReads.ts"
import { actionLink, CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate, vaultCredentialPath, withAnchor } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { SessionKey } from "../effect-ui/SessionCache.ts"
import { signInSearch } from "../return-to.ts"
import { capturesOutputs } from "../session-capture.ts"
import { runBudgetUse } from "../session-usage-format.ts"
import { sessionPath } from "../session-navigation.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"
import { isModelKeyError, modelKeysLink } from "./ModelKeyError.ts"

const AutomationRunFiles = Component.lazy("AutomationRunFiles", () =>
	import("./AutomationRunFiles.ts").then((module) => module.AutomationRunFiles),
)
const AutomationRunReply = Component.lazy("AutomationRunReply", () =>
	import("./AutomationRunReply.ts").then(({ AutomationRunReply }) => AutomationRunReply),
)
const AutomationRunTask = Component.lazy("AutomationRunTask", () =>
	import("./AutomationRunTask.ts").then(({ AutomationRunTask }) => AutomationRunTask),
)

const RunDelivery = Component.lazy("AutomationRunDelivery", () =>
	import("./AutomationRunDelivery.ts").then(({ AutomationRunDelivery }) => AutomationRunDelivery),
)
const RunRecovery = Component.lazy("AutomationRunRecovery", () =>
	import("./AutomationRunRecovery.ts").then(({ AutomationRunRecovery }) => AutomationRunRecovery),
)

const CopyResult = Component.lazy("CopyRunResult", () =>
	import("@checkfu/ui/clipboard").then(({ CopyButton }) => CopyButton),
)

const styles = stylex.create({
	stack: { display: "grid", gap: space.lg },
	status: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.sm },
	issue: { flexBasis: "100%" },
	resultPanel: {
		display: "grid",
		gap: space.md,
		minWidth: 0,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		borderRadius: radius.lg,
		padding: space.xl,
	},
	resultHeader: { justifyContent: "space-between" },
	resultText: { maxBlockSize: "24rem", overflowY: "auto", overflowWrap: "anywhere" },
	disclosure: { border: `1px solid ${color.border}`, borderRadius: radius.lg, padding: space.xl },
	summary: { cursor: "pointer", fontSize: font.sm, fontWeight: 500 },
	disclosureBody: { paddingTop: space.lg },
})
const RunPath = Component.lazy("AutomationRunPathDetails", () =>
	import("./AutomationRunPath.ts").then(({ AutomationRunPathDetails }) => AutomationRunPathDetails),
)
const Rerun = Component.lazy("AutomationRerun", () =>
	import("./AutomationRerun.ts").then(({ AutomationRerun }) => AutomationRerun),
)
const RunKey = { id: Schema.String, run: Schema.Finite }
const SessionUpdate = Schema.Struct({ ...SessionKey, activity: RunSessionActivity })
const ApprovalAnswer = Schema.Struct({
	runId: Schema.String,
	node: Schema.String,
	visit: Schema.optionalKey(Schema.Int),
	branchId: Schema.optionalKey(Schema.String),
	resolution: Schema.Literals(["approved", "declined"]),
})
const ApprovalResponse = Schema.Struct({ error: Schema.NullOr(CollectionError) })
const Model = Schema.Struct({
	taskOpen: Schema.Boolean,
	expired: Schema.Finite,
	live: Schema.NullOr(SessionUpdate),
	disconnected: Schema.NullOr(Schema.String),
	approval: Schema.NullOr(
		Schema.Struct({
			answer: ApprovalAnswer,
			branch: Schema.NullOr(Schema.String),
			response: Schema.NullOr(ApprovalResponse),
		}),
	),
})
const StepLink = { href: Schema.String, anchor: Schema.String }
const Message = UiSchema.TaggedEnum({
	RetryAccess: {},
	Link: { href: Schema.String },
	OpenStep: StepLink,
	Retry: {},
	PollRun: {},
	Expired: { at: Schema.Finite },
	RefreshStatus: {},
	RetryToolOutcome: {},
	AnswerApproval: ApprovalAnswer.fields,
	ApprovalFinished: { runId: Schema.String, ...ApprovalResponse.fields },
	ToggleTask: { open: Schema.Boolean },
	SessionUpdated: { update: SessionUpdate },
	SessionDisconnected: SessionKey,
	SessionRead: {},
})
const statusBadge = {
	starting: ["Starting", "blue"],
	running: ["Running", "blue"],
	waiting: ["Waiting for input", "yellow"],
	idle: ["Idle", "green"],
	terminated: ["Terminated", "red"],
	archived: ["Archived", "gray"],
} as const
const firstTurnNeedsUpdate = (run: Pick<AutomationRunRow, "status" | "first_turn">): boolean =>
	run.status === "started" &&
	(run.first_turn === undefined ||
		run.first_turn.status === "running" ||
		run.first_turn.status === "requires_action")

const runNeedsRefresh = (run: AutomationRunRow | undefined) =>
	run?.status === "queued" || run?.status === "running" || run?.status === "waiting"

type ApprovalWait = NonNullable<AutomationRunRow["wait"]> & { readonly branch_id?: string }

const approvalWaits = (run: AutomationRunRow | undefined): ReadonlyArray<ApprovalWait> =>
	run?.status === "waiting"
		? [
				...(run.wait?.kind === "approval" ? [run.wait] : []),
				...(run.branch_waits?.filter(({ kind }) => kind === "approval") ?? []),
			]
		: []

const sameVisit = (answer: typeof ApprovalAnswer.Type, wait: ApprovalWait | undefined) =>
	wait !== undefined &&
	answer.node === wait.node &&
	(answer.visit ?? 1) === (wait.visit ?? 1) &&
	answer.branchId === wait.branch_id

const FocusApprovalReceipt = Mount.make(
	"AutomationRun.FocusApprovalReceipt",
	{},
	(receipt: HTMLParagraphElement) =>
		Effect.sync(() => {
			const document = receipt.ownerDocument
			document.defaultView?.requestAnimationFrame(() => {
				const active = document.activeElement
				const panel = receipt.parentElement
				if (receipt.isConnected && (focusIsFree(document) || panel?.contains(active))) {
					receipt.focus()
				}
			})
			return Component.noop
		}),
)

const refusedByServer = new Set(["http_status_refused", "tool_status_refused"])
const VaultCredential = Schema.Struct({ vault_id: Schema.String, credential_id: Schema.String })
const credentialOfStep = (node: unknown) =>
	Option.getOrUndefined(
		Schema.decodeUnknownOption(
			Schema.Union([VaultCredential, Schema.Struct({ credential: VaultCredential })]),
		)(node).pipe(Option.map((step) => ("credential" in step ? step.credential : step))),
	)

const recoveryNotes = new Map([
	["agent_unavailable", "Review the selected Agent before running again."],
	["environment_unavailable", "Review the selected Environment before running again."],
	["resource_unavailable", "Review the mounted resources before running again."],
])

const toolOutcomeOf = (run: AutomationRunRow | undefined) => {
	const firstTurn = run?.first_turn
	return typeof run?.session_id === "string" &&
		firstTurn !== undefined &&
		firstTurn.status !== "running"
		? { sessionId: run.session_id, seq: firstTurn.event_seq, turn: 1 }
		: undefined
}

const followRunSession = (sessionId: string, after: number) =>
	Stream.unwrap(
		Effect.promise(() =>
			import("../session-event-stream.ts").then(({ watchSessionEvents }) =>
				watchSessionEvents<typeof Message.Type>(
					sessionId,
					after,
					(event) => {
						const activity = runSessionActivityOf(event)
						return activity === undefined
							? undefined
							: Message.SessionUpdated({ update: { sessionId, activity } })
					},
					Message.SessionDisconnected({ sessionId }),
				),
			),
		),
	)

const latestActivity = (
	sessionId: string | null | undefined,
	snapshot: typeof RunSessionActivity.Type | undefined,
	live: typeof SessionUpdate.Type | null,
) =>
	live !== null && live.sessionId === sessionId && live.activity.seq > (snapshot?.seq ?? 0)
		? live.activity
		: snapshot

class OpenRunStep extends Command.Service<OpenRunStep>()("dashboard/OpenRunStep", {
	args: StepLink,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Router.Router,
			(router) =>
				({ href, anchor }) =>
					router
						.navigate(href)
						.pipe(Effect.tap(() => Effect.sync(() => document.getElementById(anchor)?.focus()))),
		),
	)
}

class RefreshStatus extends Command.Service<RefreshStatus>()("dashboard/RefreshRunSessionStatus", {
	args: { ...SessionKey, run: Schema.optionalKey(Schema.Struct(RunKey)) },
	invalidates: ({ sessionId, run }) => [
		ReadRunSessionStatus.entry({ sessionId }),
		...(run === undefined ? [] : [GetAutomationRun.entry(run)]),
	],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
const target = ({ id, run }: { readonly id: string; readonly run: string }) => {
	const number = readAutomationRunNumber(run)
	return number === undefined ? undefined : { id, run: number }
}

class ReloadRun extends Command.Service<ReloadRun>()("dashboard/ReloadRun", {
	args: RunKey,
	invalidates: (args) => [GetAutomationRun.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

class AnswerRunApproval extends Command.Service<AnswerRunApproval>()(
	"dashboard/AnswerRunApproval",
	{
		args: ApprovalAnswer,
		success: Message,
		invalidates: () => [AutomationRunsChanged],
	},
) {
	static readonly layer = this.toLayer(({ runId, node, visit, branchId, resolution }) => {
		return Effect.tryPromise({
			try: () => import("../workflow-api.ts"),
			catch: (cause) => ({ cause }),
		}).pipe(
			Effect.flatMap(({ workflowApi }) =>
				workflowApi.resolveApproval(runId, node, resolution, visit, branchId),
			),
			Effect.match({
				onSuccess: () => Message.ApprovalFinished({ runId, error: null }),
				onFailure: ({ cause: error }) =>
					Message.ApprovalFinished({ runId, error: collectionError(error) }),
			}),
		)
	})
}

export const AutomationRun = Html.component({
	name: "AutomationRun",
	props: Schema.Struct({
		id: Schema.String,
		run: Schema.String,
		runs: Schema.optionalKey(Schema.String),
		page: Schema.optionalKey(Schema.String),
		from: Schema.optionalKey(Schema.String),
	}),
	model: Model,
	message: Message,
	restore: false,
	queries: {
		role: {
			query: ReadRole,
			args: ({ queries }) =>
				approvalWaits(valueOf(queries.run)).length > 0 ? { visit: 0 } : undefined,
			restore: false,
		},
		automation: {
			query: GetAutomation,
			args: ({ props }) => ({ id: props.id }),
			dropPrevious: true,
		},
		run: { query: GetAutomationRun, args: ({ props }) => target(props), dropPrevious: true },
		sessionStatus: {
			query: ReadRunSessionStatus,
			onChange: () => Message.SessionRead(),
			args: ({ queries }) => {
				const run = valueOf(queries.run)
				return run?.status === "started" && run.session_id !== null
					? { sessionId: run.session_id }
					: undefined
			},
			dropPrevious: true,
		},
		firstTurnError: {
			query: ReadFirstTurnError,
			args: ({ queries }) => {
				const run = valueOf(queries.run)
				return run?.first_turn?.status === "failed" && run.session_id !== null
					? { sessionId: run.session_id }
					: undefined
			},
			dropPrevious: true,
		},
		toolOutcome: {
			query: ReadRunToolOutcome,
			args: ({ queries }) => toolOutcomeOf(valueOf(queries.run)),
			dropPrevious: true,
		},
		agent: {
			query: GetAgent,
			args: ({ queries }) => valueOf(queries.run)?.agent ?? undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		head: ({ queries }) => {
			const automation = valueOf(queries.automation)
			const run = valueOf(queries.run)
			return automation === undefined ||
				run === undefined ||
				errorOf(queries.automation)?.signedOut === true ||
				errorOf(queries.run)?.signedOut === true
				? []
				: [Head.title(`${automation.name} · Run #${run.run} · Checkfu`)]
		},
		init: () => ({ expired: 0, taskOpen: false, live: null, disconnected: null, approval: null }),
		subscriptions: ({ queries, model }) => {
			const run = valueOf(queries.run)
			const sessionId = run?.session_id ?? undefined
			const snapshot = latestActivity(sessionId, valueOf(queries.sessionStatus), model.live)
			const problem = errorOf(queries.run)
			// The Session can advance between the Run read and attaching the event stream.
			return [
				approvalDeadline(
					approvalWaits(run).map((wait) => Date.parse(wait.expires_at)),
					model.expired,
					Message.Expired,
				),
				run !== undefined &&
					runNeedsRefresh(run) &&
					problem?.signedOut !== true &&
					problem?.unavailable !== true &&
					Subscription.make("active-automation-run", run.id, () =>
						Stream.fromIterable([1000, 2000, 4000, 8000]).pipe(
							Stream.concat(Stream.forever(Stream.succeed(15_000))),
							Stream.mapEffect((delay) => Effect.sleep(delay).pipe(Effect.as(Message.PollRun()))),
						),
					),
				sessionId !== undefined &&
					sessionId !== model.disconnected &&
					snapshot !== undefined &&
					snapshot.status !== "archived" &&
					Subscription.make("run-session-status", sessionId, () =>
						Stream.make(Message.SessionUpdated({ update: { sessionId, activity: snapshot } })).pipe(
							Stream.concat(followRunSession(sessionId, snapshot.seq)),
						),
					),
			]
		},
		update: {
			RetryAccess: ($) => $.run(RetryRole.make({ visit: 0 })),
			ToggleTask: ($, { open }) => $.evolve({ taskOpen: open }),
			SessionDisconnected: ($, { sessionId }) =>
				valueOf($.queries.run)?.session_id === sessionId
					? $.evolve({ disconnected: sessionId })
					: $.model,
			SessionRead: ($) =>
				$.model.disconnected !== null &&
				AsyncResult.isSuccess($.queries.sessionStatus) &&
				!$.queries.sessionStatus.waiting
					? $.evolve({ disconnected: null })
					: $.model,
			SessionUpdated: ($, { update }) => {
				const run = valueOf($.queries.run)
				if (run?.session_id !== update.sessionId) {
					return $.model
				}
				return firstTurnNeedsUpdate(run) && update.activity.seq > (run.first_turn?.event_seq ?? 0)
					? $.evolve({ live: update }).run(ReloadRun.make({ id: $.props.id, run: run.run }))
					: $.evolve({ live: update })
			},
			RefreshStatus: ($) => {
				const run = valueOf($.queries.run)
				if (run === undefined || run.session_id === null || $.queries.sessionStatus.waiting) {
					return $.model
				}
				return $.run(
					RefreshStatus.make({
						sessionId: run.session_id,
						...(firstTurnNeedsUpdate(run) ? { run: { id: $.props.id, run: run.run } } : {}),
					}),
				)
			},
			RetryToolOutcome: ($) => {
				const outcome = toolOutcomeOf(valueOf($.queries.run))
				return outcome === undefined || $.queries.toolOutcome.waiting
					? $.model
					: $.run(ReloadRunToolOutcome.make(outcome))
			},
			AnswerApproval: ($, { runId, node, visit, branchId, resolution }) => {
				const answer = {
					runId,
					node,
					resolution,
					...(visit === undefined ? {} : { visit }),
					...(branchId === undefined ? {} : { branchId }),
				}
				const run = valueOf($.queries.run)
				const prior = $.model.approval
				const wait = approvalWaits(run).find((candidate) => sameVisit(answer, candidate))
				if (
					!mayWrite($.queries.role) ||
					run?.id !== runId ||
					run.automation_id !== $.props.id ||
					run.run !== readAutomationRunNumber($.props.run) ||
					wait === undefined ||
					Date.parse(wait.expires_at) <= $.model.expired ||
					(prior?.answer.runId === runId &&
						(prior.response === null ||
							(prior.response.error === null && sameVisit(prior.answer, wait))))
				) {
					return $.model
				}
				const branch = branchId === undefined ? null : (wait.message ?? node)
				return $.evolve({ approval: { answer, branch, response: null } }).run(
					AnswerRunApproval.make(answer),
				)
			},
			ApprovalFinished: ($, { runId, error }) =>
				$.model.approval?.answer.runId === runId
					? $.evolve({ approval: { ...$.model.approval, response: { error } } })
					: $.model,
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			OpenStep: ($, { href, anchor }) => $.run(OpenRunStep.make({ href, anchor })),
			Retry: ($) => {
				const args = target($.props)
				return args === undefined ? $.model : $.run(ReloadRun.make(args))
			},
			Expired: ($, { at }) => $.evolve({ expired: at }),
			PollRun: ($) => {
				const run = valueOf($.queries.run)
				return run === undefined ||
					!runNeedsRefresh(run) ||
					$.queries.run.waiting ||
					document.visibilityState === "hidden"
					? $.model
					: $.run(ReloadRun.make({ id: run.automation_id, run: run.run }))
			},
		},
		view: (h, { taskOpen, live, approval, disconnected, expired }) => {
			const { id, runs, page } = h.props
			const links = automationLinks(id, h.props.from)
			const filter = readRunHistoryFilter(runs)
			const args = target(h.props)
			const automation = valueOf(h.queries.automation)
			const run = valueOf(h.queries.run)
			const agent = valueOf(h.queries.agent)
			const activity = latestActivity(run?.session_id, valueOf(h.queries.sessionStatus), live)
			const issue = activity?.issue
			const status = activity?.status
			const unavailable =
				errorOf(h.queries.sessionStatus) !== undefined ||
				(disconnected !== null && disconnected === run?.session_id)
			const problem = errorOf(h.queries.run)
			const toolOutcomeError = errorOf(h.queries.toolOutcome)
			const history = links.detail(filter, page)
			const workspaceHistory = workspaceRunHistoryOrigin(h.props.from)
			const runHref = (run: number) =>
				workspaceHistory === undefined
					? links.run(run, filter, page)
					: hrefWith(automationRunPath(id, run), { from: workspaceHistory })
			const returnToRun =
				run === undefined ? history : withAnchor(history, automationRunHistoryAnchor(run.run))
			const go = (href: string) => Message.Link({ href })
			const link = (href: string, text: string) =>
				routeLink(h, href, go(href)).attrs(sx(ui.underlined)).children(text)
			const review = !unavailable ? activity?.review : undefined
			const session =
				run?.status === "started" && run.session_id !== null
					? sessionPath(run.session_id, {
							from: runHref(run.run),
							review,
						})
					: undefined
			const schedule = automation?.schedule
			const zone = automationZone(schedule)
			const result = run === undefined ? undefined : runResult(run)
			const retainedOutputs =
				run?.stored_outputs_available === true ||
				run?.result !== undefined ||
				run?.steps?.some(
					({ output, stored_output }) => (output ?? stored_output?.preview) !== undefined,
				) === true
			const storedOutputs =
				run?.stored_outputs_available !== undefined ||
				run?.steps?.some(({ stored_output }) => stored_output !== undefined)
			const finished =
				run !== undefined &&
				run.status !== "queued" &&
				run.status !== "running" &&
				run.status !== "waiting"
			const showFailedStep = () => {
				if (run?.status !== "failed" || run.steps?.at(-1)?.error === undefined) {
					return null
				}
				const anchor = automationRunStepAnchor(run.steps.length - 1)
				const href = withAnchor(runHref(run.run), anchor)
				return routeLink(h, href, Message.OpenStep({ href, anchor }))
					.attrs(sx(ui.underlined))
					.children("Show failed step")
			}
			const failedTurn = run?.first_turn?.status === "failed" ? run.first_turn.stop_reason : null
			const failure = failedTurn === null ? null : runSessionStopIssue[failedTurn]
			const firstTurnError = valueOf(h.queries.firstTurnError) ?? null
			const cause = run?.error ?? firstTurnError
			const failedStep = run?.status === "failed" ? run.steps?.at(-1) : undefined
			const childRun = childRunPath(failedStep?.child_run_id)
			const credential =
				failedStep?.error === undefined || !refusedByServer.has(failedStep.error.type)
					? undefined
					: credentialOfStep(automation?.workflow.definition.nodes[failedStep.node])
			const repairs =
				run === undefined
					? null
					: h.div.attrs(sx(styles.status)).children(
							cause === null || !isModelKeyError(cause.type) ? null : modelKeysLink(h),
							firstTurnError?.runBudget === true
								? actionLink(h, history, go(history), "outline").children("Review automation")
								: null,
							credential === undefined
								? null
								: ButtonLink(
										h,
										vaultCredentialPath(credential.vault_id, credential.credential_id),
										{
											size: "sm",
											variant: "outline",
										},
									)
										.attrs({ target: "_blank", rel: "noopener" })
										.children("Open credential (new tab)"),
							automation === undefined || automation.status === "archived"
								? null
								: Rerun(h, {
										key: run.id,
										props: {
											automation: id,
											runId: run.id,
											run: run.run,
											start: automation.workflow.start,
										},
										onEmit: {
											Queued: ({ run }) => go(runHref(run)),
											SignIn: () => go(hrefWith("/sign-in", signInSearch(runHref(run.run)))),
										},
										fallback: (result) => loadingPart(h, result, "rerun"),
									}),
						)
			const recovery =
				run?.status === "failed" &&
				run.error !== null &&
				automation !== undefined &&
				automation.status !== "archived"
					? recoveryNotes.get(run.error.type)
					: undefined
			const issueTurn =
				issue !== undefined &&
				(failure === null || issue.turn !== 1) &&
				run?.status === "started" &&
				run.session_id !== null
					? sessionPath(run.session_id, {
							from: runHref(run.run),
							turn: issue.turn,
						})
					: undefined
			const time = (at: string) => h.time.attr("datetime", at).children(firingLabel(at, zone))
			const waiting = approvalWaits(run)
			const answer = approval !== null && approval.answer.runId === run?.id ? approval : null
			const approvalPanel = () => {
				if (run === undefined || (waiting.length === 0 && answer === null)) {
					return null
				}
				const recorded = answer?.response?.error === null
				const submitting = answer !== null && answer.response === null
				const error = answer?.response?.error
				const decide = (wait: ApprovalWait, resolution: typeof ApprovalAnswer.Type.resolution) =>
					Button(h, { size: "sm", variant: resolution === "approved" ? "default" : "outline" })
						.disabled(submitting || problem !== undefined)
						.on(
							"click",
							Message.AnswerApproval({
								runId: run.id,
								node: wait.node,
								...(wait.visit === undefined ? {} : { visit: wait.visit }),
								...(wait.branch_id === undefined ? {} : { branchId: wait.branch_id }),
								resolution,
							}),
						)
						.children(resolution === "approved" ? "Approve" : "Decline")
				return h.section
					.attrs({ "aria-label": "Workflow approval", ...sx(styles.resultPanel) })
					.children(
						h.h2.attrs(sx(ui.medium)).children("Workflow approval"),
						accessFailure(h, h.queries.role, Message.RetryAccess()),
						recorded
							? h.p
									.attrs({ role: "status", tabindex: "-1" })
									.onMount(FocusApprovalReceipt({}))
									.children(
										`Approval ${answer.answer.resolution === "approved" ? "recorded" : "declined"}${
											answer.branch === null ? "." : `: ${answer.branch}`
										}`,
									)
							: null,
						error === null || error === undefined
							? null
							: Callout(h, "error", [
									error.message,
									error.signedOut
										? link(hrefWith("/sign-in", signInSearch(runHref(run.run))), "Sign in")
										: null,
								]),
						...waiting
							.filter((wait) => !(recorded && sameVisit(answer.answer, wait)))
							.map((wait) => {
								const missing = missingValues(wait)
								return h.div.children(
									wait.message === null ? null : h.p.children(wait.message),
									missing === null ? null : h.p.children(missing),
									h.p
										.attrs(sx(ui.controlHint))
										.children(
											`Step ${wait.node}${wait.visit === undefined ? "" : ` · Visit ${wait.visit}`} · Expires `,
											time(wait.expires_at),
										),
									Date.parse(wait.expires_at) <= expired &&
										!(submitting && sameVisit(answer.answer, wait))
										? h.p.children("Expired")
										: !mayWrite(h.queries.role)
											? null
											: h.div
													.attrs(sx(styles.status))
													.children(decide(wait, "approved"), decide(wait, "declined")),
								)
							}),
						submitting ? h.p.attr("role", "status").children("Recording decision…") : null,
					)
			}
			return h.div.attrs(sx(styles.stack)).children(
				PageHeader(h, {
					title: args === undefined ? "Automation run" : `Run #${args.run}`,
					focus: true,
					breadcrumb: [
						link(links.catalog, "Automations"),
						...(workspaceHistory === undefined ? [] : [link(workspaceHistory, "Workflow runs")]),
						link(returnToRun, automation?.name ?? "Run history"),
					],
					...(result === undefined
						? {}
						: {
								accessory: [
									h.span
										.attrs({ role: "status", "aria-label": "Automation result" })
										.children(Chip(h, result[0], result[1])),
								],
							}),
					...(run === undefined
						? {}
						: {
								actions: [
									...(runNeedsRefresh(run)
										? [
												Button(h, { size: "sm", variant: "outline" })
													.disabled(h.queries.run.waiting)
													.on("click", Message.Retry())
													.children("Refresh run"),
											]
										: []),
									...(session === undefined
										? []
										: [
												actionLink(h, session, go(session), "default").children(
													review === undefined ? "Open session" : "Review tool request",
												),
											]),
								],
							}),
				}),
				args === undefined
					? Callout(h, "error", ["The run number must be a positive integer."])
					: run === undefined
						? problem === undefined
							? h.p.attr("role", "status").children("Loading run…")
							: Callout(h, "error", [
									problem.unavailable ? "This run could not be found." : problem.message,
									" ",
									problem.signedOut
										? link(hrefWith("/sign-in", signInSearch(runHref(args.run))), "Sign in")
										: problem.unavailable
											? null
											: Button(h, { size: "sm", variant: "outline" })
													.on("click", Message.Retry())
													.children("Try again"),
								])
						: h.section.attrs({ "aria-label": "Run details", ...sx(styles.stack) }).children(
								approvalPanel(),
								run.error === null
									? null
									: Callout(h, "error", [
											h.p.children(run.error.message),
											showFailedStep(),
											childRun === undefined ? null : link(childRun, "Open child run"),
											run.recoverable_step === undefined
												? null
												: RunRecovery(h, {
														key: run.id,
														props: {
															runId: run.id,
															run: run.run,
															node: run.recoverable_step.branch?.node ?? run.recoverable_step.node,
															available: !h.queries.run.waiting && problem === undefined,
														},
														onEmit: { Queued: ({ run }) => go(runHref(run)) },
													}),
											recovery === undefined
												? null
												: h.div
														.attrs(sx(styles.status))
														.children(
															h.span.children(recovery),
															actionLink(h, history, go(history), "outline").children(
																"Review automation",
															),
														),
											repairs,
										]),
								failure === null || run.session_id === null || run.error !== null
									? null
									: Callout(h, "error", [
											h.p.children(firstTurnError?.message ?? `First turn: ${failure}.`),
											link(
												sessionPath(run.session_id, { from: runHref(run.run), turn: 1 }),
												"Show failed turn",
											),
											repairs,
										]),
								valueOf(h.queries.toolOutcome) === true
									? Callout(h, "info", [
											"A tool outcome is unconfirmed. Check the provider before rerunning.",
										]).attr("role", "status")
									: toolOutcomeError === undefined
										? null
										: Callout(h, "error", [
												"Could not verify tool outcomes. Check the provider before rerunning. ",
												toolOutcomeError.signedOut
													? link(
															hrefWith("/sign-in", signInSearch(runHref(run.run))),
															"Sign in to retry",
														)
													: Button(h, { size: "sm", variant: "outline" })
															.disabled(h.queries.toolOutcome.waiting)
															.on("click", Message.RetryToolOutcome())
															.children("Retry tool check"),
											]),
								run.session_id !== null && run.first_turn?.status === "completed"
									? AutomationRunReply(h, {
											props: {
												reply: { sessionId: run.session_id, endSeq: run.first_turn.event_seq },
												turnHref: sessionPath(run.session_id, {
													from: runHref(run.run),
													turn: 1,
												}),
											},
											fallback: (result) =>
												h.p
													.attrs({ role: "status", ...sx(ui.hint) })
													.children(
														AsyncResult.isFailure(result)
															? "The reply could not be displayed. Open the Session to read it."
															: "Loading reply…",
													),
										})
									: null,
								run.session_id === null
									? null
									: h.details
											.attrs({
												"aria-label": "Original task",
												open: taskOpen ? "" : undefined,
												...sx(styles.disclosure),
											})
											.on("toggle", ({ open }) => Message.ToggleTask({ open }))
											.children(
												h.summary.attrs(sx(styles.summary)).children("Original task"),
												taskOpen
													? h.div.attrs(sx(styles.disclosureBody)).children(
															AutomationRunTask(h, {
																key: run.session_id,
																props: { sessionId: run.session_id },
																fallback: (result) =>
																	h.p
																		.attr("role", "status")
																		.children(
																			AsyncResult.isFailure(result)
																				? "The original task could not be displayed. Open the Session to read it."
																				: "Loading original task…",
																		),
															}),
														)
													: null,
											),
								run.result === undefined
									? null
									: h.section.attrs({ "aria-label": "Result", ...sx(styles.resultPanel) }).children(
											h.div.attrs(sx(styles.status, styles.resultHeader)).children(
												h.h2.attrs(sx(ui.medium)).children("Result"),
												run.result === ""
													? null
													: CopyResult(h, {
															props: { value: run.result, label: "Copy result" },
														}),
											),
											h.p
												.attrs({
													tabindex: "0",
													...sx(ui.body, ui.preserveLines, styles.resultText),
												})
												.children(run.result === "" ? "Empty result." : run.result),
										),
								DescriptionList(h, [
									...Description(
										h,
										"Trigger",
										run.trigger.type === "schedule"
											? ["Scheduled for ", time(run.trigger.scheduled_at)]
											: [runSourceLabel(run.trigger.type, run.incoming)],
									),
									...Description(h, "Recorded", [time(run.created_at)]),
									...(run.budget === undefined
										? []
										: Description(h, "Model spend", [runBudgetUse(run.budget)])),
									...(run.recovered_from === undefined
										? []
										: Description(h, "Resumed from", [
												link(runHref(run.recovered_from.run), `Run ${run.recovered_from.run}`),
												run.recovered_from.branch === undefined
													? `, step ${run.recovered_from.position} (${run.recovered_from.node})`
													: `, branch step ${run.recovered_from.branch.position} (${run.recovered_from.branch.node})`,
											])),
									...(run.automation_revision === undefined
										? []
										: Description(h, "Automation version", [
												link(
													links.version(run.automation_revision, run.run, filter, page),
													`Revision ${run.automation_revision}`,
												),
											])),
									...(session === undefined
										? []
										: Description(h, "Session status", [
												h.div
													.attrs({
														role: "group",
														"aria-label": "Session status",
														...sx(styles.status),
													})
													.children(
														h.span
															.attr("role", "status")
															.children(
																unavailable
																	? "Status unavailable"
																	: status === undefined
																		? "Checking…"
																		: Chip(h, statusBadge[status][0], statusBadge[status][1]),
															),
														Button(h, { size: "sm", variant: "ghost" })
															.disabled(h.queries.sessionStatus.waiting)
															.on("click", Message.RefreshStatus())
															.children("Refresh status"),
													),
												!unavailable && issue !== undefined && issueTurn !== undefined
													? h.p
															.attrs({
																role: "status",
																"aria-label": "Latest turn issue",
																...sx(ui.controlHint, styles.issue),
															})
															.children(link(issueTurn, `Turn ${issue.turn}`), ` · ${issue.reason}`)
													: null,
											])),
									...(run.wait === undefined || run.wait.kind === "approval"
										? []
										: Description(h, "Waiting step", [
												`${run.wait.node} (${run.wait.kind})`,
												...(run.wait.message === null ? [] : [h.p.children(run.wait.message)]),
												h.p.children("Expires ", time(run.wait.expires_at)),
											])),
									...(run.agent === null
										? []
										: Description(h, "Agent", [
												link(
													hrefWith(`/agents/${encodeURIComponent(run.agent.id)}`, {
														version: run.agent.version,
													}),
													`${agent?.name ?? run.agent.id} v${run.agent.version}`,
												),
											])),
								]),
								run.trigger.type === "schedule" && !storedOutputs && !finished
									? null
									: RunDelivery(h, {
											key: run.id,
											props: {
												run: run.id,
												retainedOutputs,
												finished,
											},
										}),
								run.steps === undefined || run.steps.length === 0
									? null
									: RunPath(h, {
											props: {
												automation: id,
												run: run.id,
												runHref: runHref(run.run),
												sessionId: run.session_id,
												steps: run.steps,
											},
											onEmit: { Open: ({ href }) => Message.Link({ href }) },
											fallback: (result) => loadingPart(h, result, "run path"),
										}),
								run.status !== "started" || run.session_id === null
									? null
									: AutomationRunFiles(h, {
											key: run.session_id,
											props: {
												sessionId: run.session_id,
												runHref: runHref(run.run),
												expectCapture: capturesOutputs(run.first_turn?.stop_reason),
											},
											fallback: (result) => loadingPart(h, result, "saved files"),
										}),
							),
			)
		},
	})
	.pipe(
		Component.provide([
			ReadRole.layer,
			RetryRole.layer,
			GetAutomation.layer,
			GetAutomationRun.layer,
			GetAgent.layer,
			AnswerRunApproval.layer,
			ReloadRun.layer,
			ReadFirstTurnError.layer,
			ReadRunSessionStatus.layer,
			ReadRunToolOutcome.layer,
			ReloadRunToolOutcome.layer,
			RefreshStatus.layer,
			OpenRunStep.layer,
		]),
	)
