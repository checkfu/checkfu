import type { SessionEvent } from "@checkfu/sdk/Api"
import { AGENT_HARNESSES, DEFAULT_AGENT_HARNESS, isAgentHarness } from "@checkfu/sdk/AgentInput"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { SessionId } from "@checkfu/sdk/Schemas"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Clock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stdio from "effect/Stdio"
import type { CheckfuClient } from "../Client.ts"
import {
	AUTH_EXIT_CODE,
	CliFailure,
	FAILURE_EXIT_CODE,
	actionRequired,
	formatClientError,
	isGatewayError,
	networkFailure,
	notFound,
	usageError,
} from "../Errors.ts"
import { decodePayload } from "../Input.ts"
import { COMMAND } from "../Invocation.ts"
import { RootCommand, getClient, renderOutput } from "../RootCommand.ts"
import { escapeTerminalControlCharacters, writeStdoutLine } from "../TerminalOutput.ts"

const DEFAULT_AGENT_NAME = "default"
const AGENT_ID_PREFIX = "agent_"
const DEFAULT_RUN_TIMEOUT_SECONDS = 60
const POLL_INTERVAL_MS = 250
const MAX_AGENT_LIST_PAGES = 20
const MAX_EVENT_LIST_PAGES = 20

const DEFAULT_MODEL_BY_HARNESS = {
	pi: "claude-sonnet-5-5",
} as const satisfies Record<AgentHarness, string>

const runFlags = {
	prompt: Argument.String("prompt").pipe(Argument.withDescription("Prompt to send to the agent")),
	agent: Flag.String("agent").pipe(
		Flag.withMetavar("ID|NAME"),
		Flag.withDescription(
			"Agent ID (agent_...) or the name of an existing agent to run with (defaults to reusing or creating an agent named default)",
		),
		Flag.optional,
	),
	environment: Flag.String("environment").pipe(
		Flag.withMetavar("ID"),
		Flag.withDescription(
			"Environment ID for a new session (defaults to the workspace's default environment)",
		),
		Flag.optional,
	),
	session: Flag.String("session").pipe(
		Flag.withMetavar("ID"),
		Flag.withDescription("Existing session ID to continue instead of creating a new session"),
		Flag.optional,
	),
	harness: Flag.Literals("harness", AGENT_HARNESSES).pipe(
		Flag.withDescription("Agent runtime harness (pi)"),
		Flag.optional,
	),
	model: Flag.String("model").pipe(
		Flag.withMetavar("MODEL"),
		Flag.withDescription("Model ID to use for the run"),
		Flag.optional,
	),
	timeout: Flag.Int("timeout").pipe(
		Flag.withMetavar("SECONDS"),
		Flag.withDescription(
			`Maximum time in seconds to wait for the turn to settle (default: ${DEFAULT_RUN_TIMEOUT_SECONDS})`,
		),
		Flag.optional,
	),
}

interface SettledRun {
	readonly type: "session_run"
	readonly session_id: SessionId
	readonly status: "idle" | "paused" | "terminated"
	readonly text: string | null
	readonly stop_reason: string | null
	readonly event_id: string
	/** The last session.error of the turn, which says why a turn that did not end normally ended. */
	readonly error: { readonly type: string; readonly message: string } | null
}

/** How a settled run ends the command: a reply, a wait for an answer, or a turn that did not finish. */
type RunEnding =
	| { readonly _tag: "Replied" }
	| { readonly _tag: "Paused" }
	| { readonly _tag: "Failed"; readonly message: string; readonly exitCode: number }

const runEnding = (settled: SettledRun): RunEnding => {
	if (settled.status === "paused") {
		return { _tag: "Paused" }
	}
	if (
		settled.status === "idle" &&
		(settled.stop_reason === "end_turn" || settled.stop_reason === "refusal")
	) {
		return { _tag: "Replied" }
	}
	const reason = settled.stop_reason === null ? "" : ` (${settled.stop_reason})`
	return settled.error === null
		? {
				_tag: "Failed",
				message: `Session ${settled.session_id} settled with status ${settled.status}${reason}.`,
				exitCode: FAILURE_EXIT_CODE,
			}
		: {
				_tag: "Failed",
				message: `Session ${settled.session_id} turn failed${reason}: ${settled.error.type}: ${settled.error.message}`,
				exitCode:
					settled.error.type === "model_authentication_error" ? AUTH_EXIT_CODE : FAILURE_EXIT_CODE,
			}
}

const optionalTrimmed = (
	value: Option.Option<string>,
	flagName: string,
): Effect.Effect<string | undefined, CliFailure> => {
	if (Option.isNone(value)) {
		return Effect.undefined
	}
	const trimmed = value.value.trim()
	if (trimmed.length === 0) {
		return Effect.fail(usageError(`${flagName} must not be empty.`))
	}
	return Effect.succeed(trimmed)
}

const resolveDefaultModel = (
	client: CheckfuClient,
	harness: AgentHarness,
): Effect.Effect<string, CliFailure> =>
	Effect.gen(function* () {
		const page = yield* client.api.models
			.list({ query: { harness, limit: 1 } })
			.pipe(Effect.mapError(formatClientError))
		const first = page.data[0]?.id
		if (first !== undefined) {
			return first
		}
		return DEFAULT_MODEL_BY_HARNESS[harness]
	})

type NamedAgent = { readonly id: string; readonly harness: string; readonly modelId: string }

/** The agents an exact name matches, or failing that the ones it matches ignoring case and edges. */
const findAgentsByName = (client: CheckfuClient, name: string) =>
	Effect.gen(function* () {
		const target = name.trim().toLowerCase()
		const exact: Array<NamedAgent> = []
		const loose: Array<NamedAgent> = []
		let page: string | undefined
		for (let i = 0; i < MAX_AGENT_LIST_PAGES; i++) {
			const response = yield* client.api.agents
				.list({
					query: {
						name,
						limit: 100,
						...(page === undefined ? {} : { page }),
					},
				})
				.pipe(Effect.mapError(formatClientError))
			for (const entry of response.data) {
				const agent = { id: entry.id, harness: entry.harness, modelId: entry.model.id }
				if (entry.name === name) {
					exact.push(agent)
				} else if (entry.name.trim().toLowerCase() === target) {
					loose.push(agent)
				}
			}
			if (response.next_page === null) {
				break
			}
			page = response.next_page
		}
		return exact.length > 0 ? exact : loose
	})

/** A named agent must exist and be the only one of that name; only the default agent is created when missing. */
const resolveOrCreateAgent = (
	client: CheckfuClient,
	options: {
		readonly agentName: string | undefined
		readonly harness: AgentHarness | undefined
		readonly model: string | undefined
	},
) =>
	Effect.gen(function* () {
		const name = options.agentName ?? DEFAULT_AGENT_NAME
		const matches = yield* findAgentsByName(client, name)
		const [only, ...others] = matches
		if (only !== undefined && others.length === 0) {
			return { ...only, created: false }
		}
		if (only !== undefined) {
			return yield* usageError(
				`${matches.length} agents are named ${name}: ${matches.map((agent) => agent.id).join(", ")}. Pass --agent with one of these ids.`,
			)
		}
		if (options.agentName !== undefined) {
			return yield* notFound(
				`No agent is named ${name}. List agents with \`checkfu agents list\`, or create one with \`checkfu agents create --name ${JSON.stringify(name)}\`.`,
			)
		}
		const targetHarness = options.harness ?? DEFAULT_AGENT_HARNESS
		const targetModel = options.model ?? (yield* resolveDefaultModel(client, targetHarness))
		const idempotencyKey = yield* client.generateIdempotencyKey
		const created = yield* client.api.agents
			.create({
				headers: { "idempotency-key": idempotencyKey },
				payload: {
					name,
					harness: targetHarness,
					model: targetModel,
				},
			})
			.pipe(Effect.mapError(formatClientError))
		return {
			id: created.id,
			harness: created.harness,
			modelId: created.model.id,
			created: true,
		}
	})

const maybeSelectRuntime = (
	client: CheckfuClient,
	sessionId: SessionId,
	current: { readonly harness: string; readonly modelId: string },
	requested: { readonly harness: AgentHarness | undefined; readonly model: string | undefined },
): Effect.Effect<void, CliFailure> =>
	Effect.gen(function* () {
		if (requested.harness === undefined && requested.model === undefined) {
			return
		}
		let targetHarness: AgentHarness
		if (requested.harness !== undefined) {
			targetHarness = requested.harness
		} else if (isAgentHarness(current.harness)) {
			targetHarness = current.harness
		} else {
			return yield* usageError(
				`Session ${sessionId} uses unrecognized harness "${current.harness}". Pass --harness explicitly.`,
			)
		}
		const targetModel =
			requested.model ??
			(targetHarness === current.harness
				? current.modelId
				: yield* resolveDefaultModel(client, targetHarness))
		if (targetHarness === current.harness && targetModel === current.modelId) {
			return
		}
		yield* client.api.sessions
			.selectRuntime({
				params: { session_id: sessionId },
				payload: {
					harness: targetHarness,
					model: targetModel,
				},
			})
			.pipe(Effect.mapError(formatClientError))
	})

/**
 * The outcome of the turn the message started: the first turn that starts after it. A turn that was already running
 * when the message was queued ends after it too, so its reply is not this message's. Undefined while that turn has not
 * started or ended yet.
 */
const collectTurnOutcomeAfterEvent = (
	client: CheckfuClient,
	sessionId: SessionId,
	runEventId: string,
	snapshotStatus: "idle" | "terminated",
): Effect.Effect<SettledRun | undefined, CliFailure> =>
	Effect.gen(function* () {
		const collected: Array<SessionEvent> = []
		let page: string | undefined
		let foundBoundary = false
		for (let i = 0; i < MAX_EVENT_LIST_PAGES && !foundBoundary; i++) {
			const response = yield* client.api.sessions
				.listEvents({
					params: { session_id: sessionId },
					query: {
						order: "desc",
						limit: 100,
						...(page === undefined ? {} : { page }),
					},
				})
				.pipe(
					Effect.catchIf(isGatewayError, () => Effect.succeed(null)),
					Effect.mapError(formatClientError),
				)
			if (response === null) {
				return undefined
			}
			for (const entry of response.data) {
				if (entry.id === runEventId) {
					foundBoundary = true
					break
				}
				collected.push(entry)
			}
			if (response.next_page === null) {
				break
			}
			page = response.next_page
		}
		let text: string | null = null
		let stopReason: string | null = null
		let status: "idle" | "paused" | "terminated" = snapshotStatus
		let error: SettledRun["error"] = null
		let started = false
		let ended = false
		for (const event of collected.toReversed()) {
			if (!started) {
				started = event.type === "session.status_running"
			} else if (event.type === "session.error") {
				error = { type: event.error.type, message: event.error.message }
			} else if (event.type === "agent.message") {
				text = event.content.map((block) => block.text).join("")
			} else if (event.type === "session.status_idle") {
				stopReason = event.stop_reason.type
				status = stopReason === "requires_action" ? "paused" : "idle"
				ended = true
				break
			}
			if (event.type === "session.status_terminated") {
				status = "terminated"
				ended = true
				break
			}
		}
		if (!ended && snapshotStatus !== "terminated") {
			return undefined
		}
		return {
			type: "session_run",
			session_id: sessionId,
			status,
			text,
			stop_reason: stopReason,
			event_id: runEventId,
			error,
		} satisfies SettledRun
	})

const executeRun = (
	client: CheckfuClient,
	sessionId: SessionId,
	prompt: string,
	timeoutSeconds: number,
): Effect.Effect<SettledRun, CliFailure> =>
	Effect.gen(function* () {
		const deadlineMs = (yield* Clock.currentTimeMillis) + timeoutSeconds * 1000
		const idempotencyKey = yield* client.generateIdempotencyKey
		const sent = yield* client.api.sessions
			.sendEvents({
				params: { session_id: sessionId },
				headers: { "idempotency-key": idempotencyKey },
				payload: { events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }] },
			})
			.pipe(Effect.mapError(formatClientError))
		const runEventId = sent.data[0]?.id
		if (runEventId === undefined) {
			return yield* networkFailure(`Session ${sessionId} did not accept the prompt.`)
		}

		while (true) {
			const snapshot = yield* client.api.sessions.get({ params: { session_id: sessionId } }).pipe(
				Effect.catchIf(isGatewayError, () => Effect.succeed(null)),
				Effect.mapError(formatClientError),
			)
			if (snapshot !== null && (snapshot.status === "idle" || snapshot.status === "terminated")) {
				const settled = yield* collectTurnOutcomeAfterEvent(
					client,
					sessionId,
					runEventId,
					snapshot.status,
				)
				if (settled !== undefined) {
					return settled
				}
			}
			const remainingMs = deadlineMs - (yield* Clock.currentTimeMillis)
			if (remainingMs <= 0) {
				break
			}
			yield* Effect.sleep(Duration.millis(Math.min(POLL_INTERVAL_MS, remainingMs)))
		}

		return yield* networkFailure(
			`Session ${sessionId} did not settle within ${timeoutSeconds} seconds.`,
		)
	})

export const runCommand = Command.make("run", runFlags, (input) =>
	Effect.gen(function* () {
		const prompt = input.prompt
		if (prompt.trim().length === 0) {
			return yield* usageError("Prompt must not be empty.")
		}
		if (prompt.length > MAX_MESSAGE_TEXT_LENGTH) {
			return yield* usageError(
				`Prompt exceeds maximum length of ${MAX_MESSAGE_TEXT_LENGTH} characters.`,
			)
		}

		const timeoutSeconds = Option.getOrElse(input.timeout, () => DEFAULT_RUN_TIMEOUT_SECONDS)
		if (timeoutSeconds <= 0) {
			return yield* usageError("--timeout must be a positive number of seconds.")
		}

		const agentRaw = yield* optionalTrimmed(input.agent, "--agent")
		const environmentId = yield* optionalTrimmed(input.environment, "--environment")
		const sessionRaw = yield* optionalTrimmed(input.session, "--session")
		const harness = Option.getOrUndefined(input.harness)
		const model = yield* optionalTrimmed(input.model, "--model")

		if (sessionRaw !== undefined && (agentRaw !== undefined || environmentId !== undefined)) {
			return yield* usageError("Cannot combine --session with --agent or --environment.")
		}

		const client = yield* getClient
		let sessionId: SessionId

		if (sessionRaw !== undefined) {
			sessionId = yield* decodePayload(SessionId, sessionRaw, "--session")
			if (harness !== undefined || model !== undefined) {
				const existingSession = yield* client.api.sessions
					.get({ params: { session_id: sessionId } })
					.pipe(Effect.mapError(formatClientError))
				yield* maybeSelectRuntime(
					client,
					sessionId,
					{
						harness: existingSession.agent.harness,
						modelId: existingSession.agent.model.id,
					},
					{ harness, model },
				)
			}
		} else {
			let sessionAgent:
				| string
				| {
						readonly type: "agent"
						readonly id: string
						readonly overrides: { readonly model: string }
				  }
			let needsRuntimeSelection = false

			if (agentRaw !== undefined && agentRaw.startsWith(AGENT_ID_PREFIX)) {
				if (harness === undefined && model !== undefined) {
					sessionAgent = { type: "agent", id: agentRaw, overrides: { model } }
				} else {
					sessionAgent = agentRaw
					needsRuntimeSelection = harness !== undefined
				}
			} else {
				const resolved = yield* resolveOrCreateAgent(client, {
					agentName: agentRaw,
					harness,
					model,
				})
				if (
					!resolved.created &&
					harness === undefined &&
					model !== undefined &&
					model !== resolved.modelId
				) {
					sessionAgent = { type: "agent", id: resolved.id, overrides: { model } }
				} else {
					sessionAgent = resolved.id
					needsRuntimeSelection = !resolved.created && harness !== undefined
				}
			}

			const sessionKey = yield* client.generateIdempotencyKey
			const session = yield* client.api.sessions
				.create({
					headers: { "idempotency-key": sessionKey },
					payload: {
						agent: sessionAgent,
						...(environmentId === undefined ? {} : { environment_id: environmentId }),
					},
				})
				.pipe(Effect.mapError(formatClientError))
			sessionId = session.id

			if (needsRuntimeSelection) {
				yield* maybeSelectRuntime(
					client,
					sessionId,
					{
						harness: session.agent.harness,
						modelId: session.agent.model.id,
					},
					{ harness, model },
				)
			}
		}

		const settled = yield* executeRun(client, sessionId, prompt, timeoutSeconds)

		const root = yield* RootCommand
		const stdio = yield* Stdio.Stdio
		const isTerminal = yield* stdio.stdoutIsTerminal
		const wantRawText =
			Option.isNone(root.transform) &&
			(root.format === "raw" ||
				(root.rawOutput && root.format === "auto") ||
				(root.format === "auto" && isTerminal))

		const ending = runEnding(settled)
		if (wantRawText) {
			if (settled.text !== null) {
				yield* writeStdoutLine(
					isTerminal ? escapeTerminalControlCharacters(settled.text) : settled.text,
				)
			}
		} else if (ending._tag !== "Failed" || Option.isNone(root.transform)) {
			// A transform picks a value out of the reply; a failed turn has none, so it prints nothing.
			yield* renderOutput(settled)
		}
		switch (ending._tag) {
			case "Replied":
				return
			case "Paused":
				return yield* actionRequired(
					`Session ${sessionId} is waiting for a tool call to be answered. Send the answer with ${COMMAND} sessions:events send --session-id ${sessionId}, and the turn continues.`,
				)
			case "Failed":
				return yield* new CliFailure({ message: ending.message, exitCode: ending.exitCode })
		}
	}),
).pipe(
	Command.withDescription("Run a prompt in a new or existing session and print the reply"),
	Command.withExamples([
		{
			command: `${COMMAND} run "Summarize the latest changes"`,
			description: "Create a session with the default agent and wait for the reply",
		},
		{
			command: `${COMMAND} run --session sess_123 "Follow up on the second item"`,
			description: "Continue an existing session with a follow-up prompt",
		},
		{
			command: `${COMMAND} run --agent agent_123 --raw-output "List open tasks"`,
			description: "Run against a specific agent and print raw reply text",
		},
	]),
)
