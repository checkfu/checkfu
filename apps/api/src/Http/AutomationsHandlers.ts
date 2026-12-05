import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	ArchiveAutomationIfCurrent,
	ArchiveAutomationIfCurrentDecision,
} from "@checkfu/domain/Automation/GuardedArchives"
import { AgentNotFound } from "@checkfu/domain/Agent/AgentNotFound.rejection"
import { EnvironmentNotFound } from "@checkfu/domain/Environment/EnvironmentNotFound.rejection"
import { AgentArchivedError } from "@checkfu/domain/Agent/AgentArchived.rejection"
import { EnvironmentArchivedError } from "@checkfu/domain/Environment/EnvironmentArchived.rejection"
import {
	AdmitAutomation,
	AutomationLimitReached,
	AutomationScheduleUnusable,
} from "@checkfu/domain/Automation/AdmitAutomation.command"
import { AdmitAutomationDecision } from "@checkfu/domain/Automation/AdmitAutomation.decision"
import { ArchiveAutomation } from "@checkfu/domain/Automation/ArchiveAutomation.command"
import { AutomationArchivedError } from "@checkfu/domain/Automation/AutomationArchived.rejection"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import { AutomationId, automationRunId } from "@checkfu/domain/Automation/Automation.id"
import { AUTOMATION_CAPACITY } from "@checkfu/domain/Automation/AutomationCapacity.id"
import { AutomationCapacityScope } from "./AutomationCapacityScope.ts"
import { AutomationRunView } from "@checkfu/domain/Automation/AutomationRunView.view"
import { AutomationView } from "@checkfu/domain/Automation/AutomationView.view"
import type { AutomationSnapshot } from "@checkfu/domain/Automation/AutomationView.view"
import { PauseAutomation } from "@checkfu/domain/Automation/PauseAutomation.command"
import type { AutomationRunFailed } from "@checkfu/domain/Automation/RecordAutomationRunFailed.command"
import type { AutomationRunStarted } from "@checkfu/domain/Automation/RecordAutomationRunStarted.command"
import { RunAutomation } from "@checkfu/domain/Automation/RunAutomation.command"
import {
	UPCOMING_FIRINGS,
	firingsAhead,
	isUsableSchedule,
	sameSchedule,
	upcomingOccurrences,
} from "@checkfu/domain/Automation/Schedule"
import { ResumeAutomation } from "@checkfu/domain/Automation/ResumeAutomation.command"
import {
	AutomationRevisionConflict,
	UpdateAutomation,
} from "@checkfu/domain/Automation/UpdateAutomation.command"
import type { AutomationUpdated } from "@checkfu/domain/Automation/UpdateAutomation.command"
import { UpdateAutomationDecision } from "@checkfu/domain/Automation/UpdateAutomation.decision"
import {
	AgentVersionNotFound,
	BoundedAgentId,
	BoundedEnvironmentId,
} from "@checkfu/domain/Session/AdmitSession.command"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import { MAX_MESSAGE_TEXT_LENGTH, MessageText } from "@checkfu/domain/Session/SessionTypes"
import { SessionView } from "@checkfu/domain/Session/SessionView.view"
import {
	AutomationSessionInputs,
	NO_SESSION_INPUTS,
	PAUSED_MANUALLY,
	decodeSessionInputs,
	encodeSessionInputs,
} from "@checkfu/domain/Automation/AutomationTypes"
import * as Cache from "effect/Cache"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import { normalizeFileMount } from "@checkfu/sdk/PathSegment"
import * as Schema from "effect/Schema"
import * as Schedule from "effect/Schedule"
import {
	EMPTY_RESOURCE_METADATA,
	encodeResourceMetadata,
	resourceMetadataFields,
} from "@checkfu/domain/ResourceMetadata"
import { CheckfuApi } from "./Api.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import type {
	Automation as AutomationResource,
	AutomationRunFirstTurn,
	CreateAutomationBody,
	UpdateAutomationBody,
} from "./Api.ts"
import { makeSessionInputs } from "./SessionInputs.ts"
import { creationTimeRange, listPage, makeLister } from "./Listing.ts"
import { containsListingTime, parseListingCursor } from "@checkfu/domain/Listing/ListingStore"
import {
	reusedKey,
	commitForStream,
	createIdentity,
	handled,
	idempotentCommandId,
	orCommitted,
	recordedAt,
	reject,
	retryAfterCommit,
} from "./HttpHelpers.ts"

export const AutomationReadWaitTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/AutomationReadWaitTimeout",
	{ defaultValue: () => "5 seconds" },
)

const notReadable = (id: AutomationId) => retryAfterCommit(`Automation ${id} is not readable yet.`)

const automationResource = (snapshot: AutomationSnapshot, now: number): AutomationResource => {
	const {
		agent_id,
		agent_version,
		text,
		runs,
		activation: _activation,
		replaced_firing: _replacedFiring,
		last_scheduled_run_at: _lastScheduledRunAt,
		upcoming,
		session_inputs,
		metadata,
		...rest
	} = snapshot
	return {
		...rest,
		...resourceMetadataFields(metadata),
		...sessionInputsOfSnapshot(session_inputs),
		agent: { id: agent_id, version: agent_version },
		initial_events: [{ type: "user.message" as const, content: [{ type: "text" as const, text }] }],
		run_count: runs,
		upcoming_runs_at:
			snapshot.status === "active"
				? firingsAhead(upcoming, now).map((at) => DateTime.makeUnsafe(at))
				: [],
	}
}

const automationRunResource = (
	automation_id: AutomationId,
	entry: {
		readonly event: AutomationRunStarted | AutomationRunFailed
		readonly envelope: { readonly at: DateTime.Utc }
	},
) => ({
	type: "automation_run" as const,
	id: automationRunId(automation_id, entry.event.run),
	automation_id,
	run: entry.event.run,
	status:
		entry.event._tag === "automation.run_started" ? ("started" as const) : ("failed" as const),
	trigger:
		entry.event.scheduled_at === null
			? { type: "manual" as const }
			: {
					type: "schedule" as const,
					scheduled_at: DateTime.makeUnsafe(entry.event.scheduled_at),
				},
	agent: { id: entry.event.agent_id, version: entry.event.agent_version },
	session_id: entry.event._tag === "automation.run_started" ? entry.event.session_id : null,
	error: entry.event._tag === "automation.run_failed" ? entry.event.error : null,
	created_at: entry.envelope.at,
})

const runPosition = (raw: string) => {
	const separator = raw.lastIndexOf("_")
	const id = Schema.decodeOption(AutomationId)(raw.slice("arun_".length, separator))
	const run = Number(raw.slice(separator + 1))
	return Option.isSome(id) &&
		Number.isSafeInteger(run) &&
		run > 0 &&
		automationRunId(id.value, run) === raw
		? { id: id.value, run }
		: undefined
}

const agentOf = (agent: string | { readonly id: string; readonly version?: number | undefined }) =>
	Effect.gen(function* () {
		const raw = typeof agent === "string" ? agent : agent.id
		const agent_id = Schema.decodeOption(AgentId)(raw)
		if (Option.isNone(agent_id)) {
			return yield* reject(404, `Agent ${raw} not found.`)
		}
		return {
			agent_id: agent_id.value,
			agent_version: typeof agent === "string" ? null : (agent.version ?? null),
		}
	})

const environmentOf = (raw: string) =>
	Effect.gen(function* () {
		const environment_id = Schema.decodeOption(EnvironmentId)(raw)
		if (Option.isNone(environment_id)) {
			return yield* reject(404, `Environment ${raw} not found.`)
		}
		return environment_id.value
	})

const textOf = (
	events: ReadonlyArray<{
		readonly content: ReadonlyArray<{ readonly text: string }>
	}>,
) =>
	Schema.decodeEffect(MessageText)(
		events
			.flatMap((event) => event.content)
			.map((block) => block.text)
			.join("\n"),
	).pipe(
		Effect.catch(() =>
			reject(
				400,
				`initial_events combined text must be between 1 and ${MAX_MESSAGE_TEXT_LENGTH} characters.`,
			),
		),
	)

const rejectUnavailableReference = (status: 404 | 409, description: string | undefined) =>
	reject(status, description ?? "Request rejected.", {
		code: ERROR_CODES.automationReferenceUnavailable,
	})

type SessionInputsPayload = Pick<
	UpdateAutomationBody,
	"resources" | "vault_ids" | "mcp_server_credentials" | "machine_credentials" | "custom_tools"
>

const givesSessionInputs = (payload: SessionInputsPayload) =>
	[
		payload.resources,
		payload.vault_ids,
		payload.mcp_server_credentials,
		payload.machine_credentials,
		payload.custom_tools,
	].some((given) => given !== undefined)

const sessionInputsOf = (payload: SessionInputsPayload, current: AutomationSessionInputs) =>
	Schema.decodeEffect(AutomationSessionInputs)({
		resources:
			payload.resources?.map((resource) =>
				resource.type === "file" ? normalizeFileMount(resource) : resource,
			) ?? current.resources,
		vault_ids: payload.vault_ids ?? current.vault_ids,
		mcp_server_credentials: payload.mcp_server_credentials ?? current.mcp_server_credentials,
		machine_credentials: payload.machine_credentials ?? current.machine_credentials,
		custom_tools: payload.custom_tools ?? current.custom_tools,
	}).pipe(Effect.catchTag("SchemaError", (error) => reject(400, error.message)))

const isDefaultSessionInputs = (inputs: AutomationSessionInputs) =>
	inputs.resources.length === 0 &&
	inputs.vault_ids.length === 0 &&
	inputs.mcp_server_credentials.length === 0 &&
	inputs.machine_credentials.length === 0 &&
	inputs.custom_tools === "refuse"

const sessionInputsOfSnapshot = (text: string | undefined): AutomationSessionInputs =>
	text === undefined
		? NO_SESSION_INPUTS
		: Option.getOrThrowWith(
				decodeSessionInputs(text),
				() => new Error("The automation's stored session inputs cannot be read."),
			)

const storedSessionInputs = (inputs: AutomationSessionInputs) => {
	if (isDefaultSessionInputs(inputs)) {
		return Effect.succeed({})
	}
	const session_inputs = encodeSessionInputs(inputs)
	return session_inputs === undefined
		? reject(400, "The automation's resources and credentials are too long to store.")
		: Effect.succeed({ session_inputs })
}

const sameSessionInputs = (left: AutomationSessionInputs, right: AutomationSessionInputs) =>
	JSON.stringify(left) === JSON.stringify(right)

const rejectUnusableSchedule = () =>
	reject(400, AutomationScheduleUnusable.annotations.description ?? "Invalid schedule.", {
		code: ERROR_CODES.automationScheduleUnusable,
	})

// Alchemy replays receipts from before UpdateAutomation declared a reply with no payload.
const updateReceiptRevision = (
	reply: typeof UpdateAutomation.reply.Type | undefined,
	events: ReadonlyArray<AutomationUpdated>,
	expectedRevision: number,
): number => reply?.revision ?? events[0]?.revision ?? expectedRevision

const UPDATE_RETRIES = 3

const present = (snapshot: AutomationSnapshot) =>
	Effect.map(Clock.currentTimeMillis, (now) => automationResource(snapshot, now))

export const AutomationsLive = HttpApiBuilder.group(CheckfuApi, "automations", (handlers) =>
	Effect.gen(function* () {
		const admission = yield* AdmitAutomationDecision
		const updates = yield* UpdateAutomationDecision
		const automations = yield* Automation
		const guardedArchive = yield* ArchiveAutomationIfCurrentDecision
		const automationViews = yield* AutomationView
		const automationRuns = yield* AutomationRunView
		const sessions = yield* SessionView
		const list = yield* makeLister
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const sessionInputs = yield* makeSessionInputs

		const referenceRefusals = {
			AgentNotFound: () => rejectUnavailableReference(404, AgentNotFound.annotations.description),
			AgentVersionNotFound: () =>
				rejectUnavailableReference(404, AgentVersionNotFound.annotations.description),
			EnvironmentNotFound: () =>
				rejectUnavailableReference(404, EnvironmentNotFound.annotations.description),
			AgentArchivedError: () =>
				rejectUnavailableReference(409, AgentArchivedError.annotations.description),
			EnvironmentArchivedError: () =>
				rejectUnavailableReference(409, EnvironmentArchivedError.annotations.description),
		}

		const checkSessionInputs = (
			id: AutomationId,
			agent_id: AgentId,
			agent_version: number | null,
			environment_id: EnvironmentId,
			inputs: AutomationSessionInputs,
			purpose?: "automation-create",
		) =>
			isDefaultSessionInputs(inputs)
				? Effect.void
				: sessionInputs
						.resolve(id, agent_id, agent_version, environment_id, inputs, purpose)
						.pipe(Effect.asVoid, Effect.catchTags(referenceRefusals))

		const committed = (id: AutomationId) =>
			Effect.gen(function* () {
				const state = yield* automations.get(id)
				if (state.status === "") {
					return yield* reject(404, `Automation ${id} not found.`)
				}
				return state
			})

		const firstTurn = Effect.fnUntraced(function* (id: SessionId) {
			const {
				entries: [latest],
			} = yield* sessions.list(Session.ref(id), {
				order: "desc",
				take: 1,
				where: {
					OR: [
						{ _tag: "session.status_running", turn: 1 },
						{ _tag: "session.status_idle", turn: 1 },
						{ _tag: "session.status_terminated", running_turn: 1 },
					],
				},
			})
			if (latest === undefined) {
				return undefined
			}
			const { event, envelope } = latest
			const source = { event_seq: envelope.seq, updated_at: envelope.at }
			switch (event._tag) {
				case "session.status_running":
					return {
						...source,
						status: "running",
						stop_reason: null,
					} satisfies AutomationRunFirstTurn
				case "session.status_terminated":
					return {
						...source,
						status: "terminated",
						stop_reason: null,
					} satisfies AutomationRunFirstTurn
				case "session.status_idle": {
					const stop_reason =
						event.interrupted_by_user === true ? "interrupted" : event.stop_reason.type
					const status =
						stop_reason === "end_turn"
							? "completed"
							: stop_reason === "interrupted" || stop_reason === "requires_action"
								? stop_reason
								: "failed"
					return { ...source, status, stop_reason } satisfies AutomationRunFirstTurn
				}
				default:
					return undefined
			}
		})

		const runResource = Effect.fnUntraced(function* (
			id: AutomationId,
			entry: Parameters<typeof automationRunResource>[1],
		) {
			const run = automationRunResource(id, entry)
			const first_turn = run.session_id === null ? undefined : yield* firstTurn(run.session_id)
			return first_turn === undefined ? run : { ...run, first_turn }
		})

		const findRun = (id: AutomationId, run: number) =>
			Effect.gen(function* () {
				const page = yield* automationRuns.list(Automation.ref(id), { after: run - 1, take: 1 })
				const entry = page.entries[0]
				if (entry === undefined || entry.event.run !== run) {
					return yield* reject(404, `Run ${run} of automation ${id} not found.`)
				}
				return yield* runResource(id, entry)
			})

		const waitForRun = Effect.fnUntraced(function* (id: AutomationId, run: number) {
			yield* automationRuns.waitFor(
				Automation.ref(id),
				{ recorded: { gte: run } },
				{ timeout: yield* AutomationReadWaitTimeout },
			)
			return yield* findRun(id, run)
		})

		const findRunById = Effect.fnUntraced(function* (
			raw: string,
			readOwner: (id: AutomationId, run: number) => ReturnType<typeof committed> = committed,
		) {
			const position = runPosition(raw)
			if (position === undefined) {
				return yield* reject(404, `Automation run ${raw} not found.`)
			}
			const { id, run } = position
			const state = yield* readOwner(id, run)
			if (run > state.runs) {
				return yield* reject(404, `Automation run ${raw} not found.`)
			}
			return yield* waitForRun(id, run).pipe(
				Effect.catchTag("WaitTimeout", () =>
					reject(503, `Automation run ${raw} is still starting.`),
				),
			)
		})

		type AutomationContent = Pick<
			AutomationSnapshot,
			| "name"
			| "description"
			| "text"
			| "session_inputs"
			| "pause_reason"
			| "last_run_at"
			| "metadata"
		>

		const fromCommitted = (id: AutomationId, known?: AutomationContent, pausedFor?: string) =>
			Effect.gen(function* () {
				const state = yield* committed(id)
				if (state.created_at === 0) {
					return yield* notReadable(id)
				}
				const content = known ?? Option.getOrNull(yield* automationViews.get(Automation.ref(id)))
				if (content === null || state.status === "") {
					return yield* notReadable(id)
				}
				const pauseReason =
					state.status !== "paused" ? null : (content.pause_reason ?? pausedFor ?? null)
				if (state.status === "paused" && pauseReason === null) {
					return yield* notReadable(id)
				}
				const now = yield* Clock.currentTimeMillis
				const schedule =
					state.schedule_expression === ""
						? null
						: {
								type: "cron" as const,
								expression: state.schedule_expression,
								timezone: state.schedule_timezone,
							}
				const snapshot: AutomationSnapshot = {
					id,
					type: "automation",
					name: content.name,
					description: content.description,
					agent_id: state.agent_id,
					agent_version: state.agent_version,
					environment_id: state.environment_id,
					text: content.text,
					schedule,
					...(content.session_inputs === undefined
						? {}
						: { session_inputs: content.session_inputs }),
					status: state.status,
					pause_reason: pauseReason,
					runs: state.runs,
					activation: state.activation,
					revision: state.revision,
					upcoming:
						schedule === null
							? []
							: upcomingOccurrences(schedule.expression, schedule.timezone, now, UPCOMING_FIRINGS),
					last_run_at: content.last_run_at,
					metadata: content.metadata,
					created_at: recordedAt(state.created_at),
					updated_at: recordedAt(state.updated_at),
					archived_at: state.archived_at === null ? null : recordedAt(state.archived_at),
				}
				return yield* present(snapshot)
			})

		const after = (
			id: AutomationId,
			receipt: { readonly stream: string; readonly version: number } | undefined,
			known?: AutomationContent,
			pausedFor?: string,
		) =>
			Effect.gen(function* () {
				if (receipt === undefined) {
					return yield* fromCommitted(id, known, pausedFor)
				}
				const result = yield* automationViews
					.get(Automation.ref(id), { atLeast: receipt })
					.pipe(orCommitted(Effect.as(Effect.void, Option.none())))
				const head = Option.getOrNull(result)
				return head === null ? yield* fromCommitted(id, known, pausedFor) : yield* present(head)
			})

		const projected = (id: AutomationId, revision?: number) =>
			Effect.gen(function* () {
				const snapshot = yield* automationViews.waitFor(
					Automation.ref(id),
					revision === undefined ? { id } : { revision: { gte: revision } },
					{ timeout: yield* AutomationReadWaitTimeout },
				)
				if (snapshot === null) {
					return yield* reject(503, `Automation ${id} projection is not ready.`)
				}
				return snapshot
			})

		const snapshotOf = (id: AutomationId) =>
			Effect.flatMap(automationViews.get(Automation.ref(id)), (found) => {
				const snapshot = Option.getOrNull(found)
				return snapshot === null ? projected(id) : Effect.succeed(snapshot)
			})

		const currentOf = (id: AutomationId, revision?: number) =>
			Effect.gen(function* () {
				const found = Option.getOrNull(yield* automationViews.get(Automation.ref(id)))
				if (found !== null && (revision === undefined || revision === found.revision)) {
					return found
				}
				const head = yield* committed(id)
				if (revision === undefined) {
					return yield* projected(id)
				}
				if (head.status === "archived") {
					return yield* new AutomationArchivedError({ automation_id: id })
				}
				const conflict = (current_revision: number) =>
					new AutomationRevisionConflict({
						automation_id: id,
						expected_revision: revision,
						current_revision,
					})
				if (head.revision !== revision) {
					return yield* conflict(head.revision)
				}
				const snapshot = yield* projected(id, revision)
				if (snapshot.revision !== revision) {
					return yield* conflict(snapshot.revision)
				}
				return snapshot
			})

		const archive = (id: AutomationId, revision?: number) =>
			Effect.gen(function* () {
				const commit =
					revision === undefined
						? yield* automations.send(new ArchiveAutomation({ automation_id: id }))
						: commitForStream(
								(yield* guardedArchive.send(
									new ArchiveAutomationIfCurrent({
										automation_id: id,
										expected_revision: revision,
									}),
								)).commits,
								`Automation/${id}`,
							)
				return yield* after(id, commit)
			}).pipe(handled)
		const pause = (id: AutomationId) =>
			Effect.flatMap(automations.send(new PauseAutomation({ automation_id: id })), (receipt) =>
				after(id, receipt, undefined, PAUSED_MANUALLY),
			)
		const unpause = (id: AutomationId) =>
			Effect.flatMap(automations.send(new ResumeAutomation({ automation_id: id })), (commit) =>
				after(id, commit),
			)

		const create = Effect.fnUntraced(function* (
			payload: CreateAutomationBody,
			idempotencyKey: string,
		) {
			const { agent_id, agent_version } = yield* agentOf(payload.agent)
			const environment_id = yield* environmentOf(payload.environment_id)
			const inputs = yield* sessionInputsOf(payload, NO_SESSION_INPUTS)
			const stored = yield* storedSessionInputs(inputs)
			const command = {
				// Keep the create receipt compatible when a deployment changes capacity assignment.
				capacity_id: AUTOMATION_CAPACITY,
				name: payload.name,
				description: payload.description ?? null,
				agent_id,
				agent_version,
				environment_id,
				text: yield* textOf(payload.initial_events),
				schedule: payload.schedule ?? null,
				...stored,
				...(payload.metadata === undefined
					? {}
					: { metadata: encodeResourceMetadata(payload.metadata) }),
			}
			const identity = yield* createIdentity(digest, random, {
				resource: "automation",
				prefix: "auto",
				key: idempotencyKey,
				body: command,
			})
			const id = AutomationId.make(identity.id)
			const wasCreated =
				identity.options === undefined
					? Effect.succeed(false)
					: Effect.map(automations.get(id), (state) => state.status !== "")
			if (!(yield* wasCreated)) {
				yield* checkSessionInputs(
					id,
					agent_id,
					agent_version,
					environment_id,
					inputs,
					"automation-create",
				).pipe(
					Effect.catch((error) =>
						Effect.flatMap(wasCreated, (created) => (created ? Effect.void : Effect.fail(error))),
					),
				)
			}
			const { capacityId } = yield* AutomationCapacityScope
			const receipt = yield* admission
				.send(
					new AdmitAutomation({
						automation_id: id,
						...command,
						capacity_id: capacityId ?? AUTOMATION_CAPACITY,
					}),
					identity.options,
				)
				.pipe(
					Effect.catchTags({
						AutomationAlreadyExists: () =>
							command.schedule === null ||
							isUsableSchedule(command.schedule.expression, command.schedule.timezone)
								? reusedKey
								: rejectUnusableSchedule(),
						AutomationScheduleUnusable: rejectUnusableSchedule,
						AgentNotFound: () =>
							rejectUnavailableReference(404, AgentNotFound.annotations.description),
						AgentVersionNotFound: () =>
							rejectUnavailableReference(404, AgentVersionNotFound.annotations.description),
						EnvironmentNotFound: () =>
							rejectUnavailableReference(404, EnvironmentNotFound.annotations.description),
						AgentArchivedError: () =>
							rejectUnavailableReference(409, AgentArchivedError.annotations.description),
						EnvironmentArchivedError: () =>
							rejectUnavailableReference(409, EnvironmentArchivedError.annotations.description),
						AutomationLimitReached: () =>
							reject(429, AutomationLimitReached.annotations.description ?? "Request rejected.", {
								code: ERROR_CODES.automationCapacityReached,
							}),
					}),
				)
			return yield* after(id, commitForStream(receipt.commits, `Automation/${id}`), {
				name: command.name,
				description: command.description,
				text: command.text,
				...stored,
				pause_reason: null,
				last_run_at: null,
				metadata: command.metadata ?? EMPTY_RESOURCE_METADATA,
			})
		})

		const update = Effect.fnUntraced(function* (id: AutomationId, payload: UpdateAutomationBody) {
			const agent = payload.agent === undefined ? undefined : yield* agentOf(payload.agent)
			const environment_id =
				payload.environment_id === undefined
					? undefined
					: yield* environmentOf(payload.environment_id)
			const text =
				payload.initial_events === undefined ? undefined : yield* textOf(payload.initial_events)
			const ref = Automation.ref(id)
			const timeout = yield* AutomationReadWaitTimeout
			const send = Effect.gen(function* () {
				const current = yield* currentOf(id, payload.revision)
				const requestedSchedule = payload.schedule
				const schedule =
					requestedSchedule === undefined
						? current.schedule
						: requestedSchedule === null
							? null
							: {
									type: "cron" as const,
									expression: requestedSchedule.expression ?? current.schedule?.expression ?? "",
									timezone: requestedSchedule.timezone ?? current.schedule?.timezone ?? "",
								}
				const currentInputs = sessionInputsOfSnapshot(current.session_inputs)
				const inputs = yield* sessionInputsOf(payload, currentInputs)
				const next = {
					name: payload.name ?? current.name,
					description:
						payload.description === undefined ? current.description : payload.description,
					agent_id: agent?.agent_id ?? BoundedAgentId.make(current.agent_id),
					agent_version: agent === undefined ? current.agent_version : agent.agent_version,
					environment_id: environment_id ?? BoundedEnvironmentId.make(current.environment_id),
					text: text ?? current.text,
					schedule,
				}
				if (
					schedule !== null &&
					!sameSchedule(schedule, current.schedule) &&
					!isUsableSchedule(schedule.expression, schedule.timezone)
				) {
					return yield* rejectUnusableSchedule()
				}
				if (givesSessionInputs(payload) || agent !== undefined || environment_id !== undefined) {
					yield* checkSessionInputs(
						id,
						AgentId.make(next.agent_id),
						next.agent_version,
						EnvironmentId.make(next.environment_id),
						inputs,
					)
				}
				const metadata =
					payload.metadata === undefined
						? current.metadata
						: yield* applyMetadataPatch(current.metadata, payload.metadata)
				const content_changed = [
					metadata !== current.metadata,
					next.name !== current.name,
					next.description !== current.description,
					next.text !== current.text,
					!sameSessionInputs(inputs, currentInputs),
				].includes(true)
				const stored = yield* storedSessionInputs(inputs)
				const receipt = yield* updates.send(
					new UpdateAutomation({
						automation_id: id,
						expected_revision: current.revision,
						...next,
						...stored,
						...(metadata === current.metadata ? {} : { metadata }),
						content_changed,
					}),
				)
				return {
					commit: commitForStream(receipt.commits, `Automation/${id}`),
					revision: updateReceiptRevision(receipt.reply, receipt.events, current.revision),
					content: {
						name: next.name,
						description: next.description,
						text: next.text,
						...stored,
						pause_reason: current.pause_reason,
						last_run_at: current.last_run_at,
						metadata,
					},
				}
			})
			const committed = yield* Effect.retry(send, {
				schedule: Schedule.recurs(UPDATE_RETRIES),
				while: (error) =>
					payload.revision === undefined && Predicate.isTagged(error, "AutomationRevisionConflict")
						? automationViews
								.waitFor(ref, { revision: { gte: error.current_revision } }, { timeout })
								.pipe(Effect.as(true))
						: false,
			}).pipe(Effect.catchTag("AutomationScheduleUnusable", rejectUnusableSchedule))
			const result = yield* after(id, committed.commit, committed.content)
			return result.revision < committed.revision
				? yield* fromCommitted(id, committed.content)
				: result
		})

		const run = Effect.fnUntraced(function* (id: AutomationId, key: string | undefined) {
			const options =
				key === undefined
					? undefined
					: { commandId: yield* idempotentCommandId(digest, "run-automation", [id, key]) }
			const receipt = yield* automations.send(new RunAutomation({ automation_id: id }), options)
			const queued = receipt.events.find((event) => event._tag === "automation.fired")
			if (queued === undefined) {
				return yield* reject(500, "The automation run receipt is missing its session ID.")
			}
			return {
				type: "automation_run" as const,
				id: automationRunId(id, queued.run),
				automation_id: id,
				run: queued.run,
				status: "queued" as const,
				trigger: { type: "manual" as const },
				session_id: queued.session_id,
			}
		})

		return handlers
			.handle("create", ({ payload, headers }) =>
				create(payload, headers["idempotency-key"]).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				update(params.automation_id, payload).pipe(handled),
			)
			.handle("list", ({ query }) =>
				list("automation", query, (id) =>
					Effect.flatMap(snapshotOf(AutomationId.make(id)), present),
				).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.flatMap(currentOf(params.automation_id), present).pipe(handled),
			)
			.handle("pause", ({ params }) => pause(params.automation_id).pipe(handled))
			.handle("unpause", ({ params }) => unpause(params.automation_id).pipe(handled))
			.handle("archive", ({ params, query }) => archive(params.automation_id, query.revision))
			.handle("run", ({ params, headers }) =>
				run(params.automation_id, headers["idempotency-key"]).pipe(handled),
			)
			.handle("listRuns", ({ params, query }) =>
				Effect.gen(function* () {
					const id = params.automation_id
					yield* committed(id)
					const after = query.page === undefined ? undefined : Number(query.page)
					const page = yield* automationRuns.list(Automation.ref(id), {
						...(after === undefined ? {} : { after }),
						take: query.limit ?? 50,
						order: query.order ?? "desc",
					})
					const runs = yield* Effect.forEach(page.entries, (entry) => runResource(id, entry), {
						concurrency: 8,
					})
					return listPage(runs, page.cursor)
				}).pipe(handled),
			)
			.handle("getRun", ({ params }) =>
				findRunById(automationRunId(params.automation_id, params.run)).pipe(handled),
			)
			.handle("getRunById", ({ params }) => findRunById(params.automation_run_id).pipe(handled))
			.handle("listAutomationRuns", ({ query }) =>
				Effect.gen(function* () {
					const range = creationTimeRange(query)
					if (query.page !== undefined) {
						const position = parseListingCursor(query.page)
						const run = runPosition(position.id)
						if (
							run === undefined ||
							(query.automation_id !== undefined && query.automation_id !== run.id) ||
							!containsListingTime(position.created_at, range)
						) {
							return yield* reject(
								400,
								"The page cursor is outside the requested automation run history.",
							)
						}
					}
					const { automation_id, ...rest } = query
					const limit = query.limit ?? 20
					const owners = yield* Cache.make({ capacity: limit, lookup: automations.get })
					const readOwner = (id: AutomationId, run: number) =>
						Cache.get(owners, id).pipe(
							Effect.filterOrElse(
								(state) => state.status !== "" && state.runs >= run,
								() => committed(id),
							),
						)
					return yield* list(
						"deployment_run",
						{
							...rest,
							...(automation_id === undefined ? {} : { deployment_id: automation_id }),
							...range,
							order: "desc",
							limit,
						},
						(id) => findRunById(id, readOwner),
					)
				}).pipe(handled),
			)
	}),
)
