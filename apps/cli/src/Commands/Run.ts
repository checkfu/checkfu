import { CreateSessionBody } from "@checkfu/sdk/Api"
import type { SessionRunResource } from "@checkfu/sdk/Api"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { AgentId, isWorkspaceModelAlias, SessionId } from "@checkfu/sdk/Schemas"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Console from "effect/Console"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as HttpClientError from "effect/http/HttpClientError"
import * as Option from "effect/Option"
import * as Stdio from "effect/Stdio"
import type { CheckfuClient } from "../Client.ts"
import {
	AUTH_EXIT_CODE,
	CliFailure,
	CONFLICT_EXIT_CODE,
	FAILURE_EXIT_CODE,
	RETRY_EXIT_CODE,
	actionRequired,
	failure,
	formatClientError,
	isApiErrorEnvelope,
	isLostConnection,
	isGatewayError,
	isUnreadWrite,
	networkFailure,
	notFound,
	unansweredMessage,
	usageError,
} from "../Errors.ts"
import { decodePayload, optionalTrimmed, parseJsonOrYamlDocument } from "../Input.ts"
import { COMMAND } from "../Invocation.ts"
import { RootCommand, getClient, renderOutput } from "../RootCommand.ts"
import { saysItsOwnStop } from "../Signals.ts"
import {
	escapeTerminalControlCharacters,
	writeStderrLine,
	writeStdoutLine,
} from "../TerminalOutput.ts"

const DEFAULT_AGENT_NAME = "default"
const AGENT_ID_PREFIX = "agent_"
const DEFAULT_RUN_TIMEOUT_SECONDS = 60
const POLL_INTERVAL_MS = 250
const MAX_AGENT_LIST_PAGES = 20
const MAX_RUN_WAIT_MS = 120_000

const runFlags = {
	prompt: Argument.String("prompt").pipe(Argument.withDescription("Prompt to send to the agent")),
	agent: Flag.String("agent").pipe(
		Flag.withMetavar("ID|NAME|JSON"),
		Flag.withDescription(
			'Agent ID or existing name. Values starting with agent_ are always IDs. For a profile or a version, pass the object that sessions create takes: {"type":"agent","id":"agent_123","profile":"stable"}. Omitting this flag reuses or creates the default agent.',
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
	model: Flag.String("model").pipe(
		Flag.withMetavar("MODEL"),
		Flag.withDescription(
			"Model ID to use for the run. With --session, the session keeps this model for later turns",
		),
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

const isSettled = (run: Pick<SessionRunResource, "status">) =>
	run.status !== "queued" && run.status !== "running"

/** A run as a command got it: whole, or as the answer to one message, which has only the first parts. */
type CommandRun = Pick<SessionRunResource, "id" | "session_id" | "status" | "error" | "warning"> &
	Partial<
		Pick<
			SessionRunResource,
			"stop_reason" | "budget_stop" | "held_by" | "output_grade" | "verification"
		>
	>

/** How a run ends the command: a reply, one that did not pass a check, a refusal, a wait for an answer, or a turn that did not finish. */
type RunEnding =
	| { readonly _tag: "Replied" }
	| { readonly _tag: "Unmet"; readonly reasons: ReadonlyArray<string> }
	| { readonly _tag: "Refused" }
	| { readonly _tag: "Paused" }
	| { readonly _tag: "Failed"; readonly message: string; readonly exitCode: number }

/** What the checks the run was asked for found wrong with its reply. */
const unmetChecks = ({ output_grade, verification }: CommandRun): ReadonlyArray<string> => {
	const reasons: Array<string> = []
	if (output_grade?.status === "invalid") {
		reasons.push(`Its reply does not match its output schema: ${output_grade.errors.join(" ")}`)
	}
	if (verification && verification.status !== "passed") {
		reasons.push(
			{
				failed: `Its verify command failed with exit code ${verification.exit_code}.`,
				timed_out: "Its verify command ran out of time.",
				error: `Its verify command could not be run: ${verification.output_excerpt}`,
			}[verification.status],
		)
	}
	return reasons
}

/** Which limit stopped a run's spend, and what lets the work go on. */
const spendStop = (
	{ session_id, stop_reason, budget_stop }: CommandRun,
	sessionKept: boolean,
): string => {
	const spent = budget_stop?.reason === "limit_reached"
	switch (budget_stop?.limit) {
		case "workspace":
			return budget_stop.budget === null
				? "A workspace budget stopped it and no longer does. Run it again."
				: `Budget "${budget_stop.budget.name}" (${budget_stop.budget.id}) ${spent ? "is spent" : "covers a request of unknown price"}. A workspace admin can raise its hard_limit or pause it with ${COMMAND} budgets update --budget-id ${budget_stop.budget.id} --hard-limit INT or ${COMMAND} budgets pause --budget-id ${budget_stop.budget.id}. You can also wait for its window to end.`
		case "automation_run":
			return spent
				? "The budget of the automation run is spent. Raise run_budget_micro_usd on the automation whose run is spent, then rerun it: a run keeps the limit it started with."
				: "The budget of the automation run covers a request of unknown price. Use a model with a known price or remove run_budget_micro_usd from the automation, then rerun it."
		case "run":
			return spent
				? "The run's own model_spend_limit_micro_usd is reached. Start another run, with a higher limit if it needs one."
				: "The run has a model_spend_limit_micro_usd and its model has no known price. Start another run without the limit, or with another model."
		case "session":
			return `The model_spend_limit_micro_usd of session ${session_id} ${spent ? "is reached. Raise" : "covers a request of unknown price. Remove"} the limit first.${sessionKept ? ` Use ${COMMAND} sessions update --session-id ${session_id} --model-spend-limit-micro-usd ${spent ? "INT" : "null"}, then send a message to continue.` : ""}`
		case "parent_session":
			return "A spend limit of the session that started this one stopped it. Continue in that session."
		case undefined:
			return `To see which limit it was, read budget_stop in ${COMMAND} sessions:events list --session-id ${session_id} --type session.status_idle --order desc --limit 1.${
				stop_reason?.type === "budget_unavailable"
					? " Without that field, a limit could not be read: try again later."
					: ""
			}`
	}
}

const runEnding = (run: CommandRun, sessionKept: boolean): RunEnding => {
	switch (run.status) {
		case "completed": {
			if (run.stop_reason?.type === "refusal") {
				return { _tag: "Refused" }
			}
			const reasons = unmetChecks(run)
			return reasons.length === 0 ? { _tag: "Replied" } : { _tag: "Unmet", reasons }
		}
		case "requires_action":
			return { _tag: "Paused" }
		default: {
			if (run.held_by) {
				const reason = run.held_by.type
				const remedy =
					reason === "budget_reached"
						? " Raise the spend limit first."
						: reason === "budget_unavailable"
							? " Restore access to the spend limit first."
							: ""
				return {
					_tag: "Failed",
					message: `Session ${run.session_id} holds a message, because the turn before it stopped (${reason}).${remedy} Send another message to continue.`,
					exitCode: FAILURE_EXIT_CODE,
				}
			}
			if (!isSettled(run)) {
				return {
					_tag: "Failed",
					message: `Session ${run.session_id} run ${run.id} is still ${run.status}. Wait for it with ${COMMAND} sessions wait --session-id ${run.session_id}. Do not send the prompt again.`,
					exitCode: RETRY_EXIT_CODE,
				}
			}
			// An interrupted turn has the stop reason of a reply; only its status says that it was stopped.
			if (run.status === "stopped" && run.error === null && run.stop_reason?.type === "end_turn") {
				return {
					_tag: "Failed",
					message: `Session ${run.session_id} run ${run.id} was interrupted.`,
					exitCode: FAILURE_EXIT_CODE,
				}
			}
			const reason = run.stop_reason ? ` (${run.stop_reason.type})` : ""
			return run.error === null
				? {
						_tag: "Failed",
						message: `Session ${run.session_id} run ${run.id} ended ${run.status}${reason}.${
							run.stop_reason?.type === "budget_reached" ||
							run.stop_reason?.type === "budget_unavailable"
								? ` ${spendStop(run, sessionKept)}`
								: ""
						}`,
						exitCode: FAILURE_EXIT_CODE,
					}
				: {
						_tag: "Failed",
						message: `Session ${run.session_id} turn failed${reason}: ${run.error.type}: ${run.error.message}`,
						exitCode:
							run.error.type === "model_authentication_error" ? AUTH_EXIT_CODE : FAILURE_EXIT_CODE,
					}
		}
	}
}

/** Ends the command as `run` ended: quietly after a reply, and otherwise with a message and an exit code. */
export const endWithRun = Effect.fnUntraced(function* (
	run: CommandRun,
	{ sessionKept }: { readonly sessionKept: boolean } = { sessionKept: true },
) {
	if (run.warning) {
		const { mcp_server_name: server, message, type } = run.warning
		yield* writeStderrLine(
			server === undefined
				? `Warning: the run went on after ${type}: ${message}`
				: `Warning: the run went on without ${server}: ${message}`,
		)
	}
	const ending = runEnding(run, sessionKept)
	switch (ending._tag) {
		case "Replied":
			return
		case "Unmet":
			return yield* failure(
				`Session ${run.session_id} run ${run.id} ended with a reply that did not pass. ${ending.reasons.join(" ")}`,
			)
		case "Refused":
			return yield* failure(
				`Session ${run.session_id} run ${run.id} ended in a refusal: the model declined, or it repeated one tool call as often as the agent's max_identical_tool_calls allows.`,
			)
		case "Paused":
			return yield* actionRequired(
				sessionKept
					? `Session ${run.session_id} is waiting for a tool call to be answered. See the call and answer it with ${COMMAND} sessions connect --session-id ${run.session_id}, or send the answer with ${COMMAND} sessions:events send --session-id ${run.session_id}. Any other message, even "yes", cancels the call.`
					: `Run ${run.id} stopped at a tool call that waits for an answer. Its session is deleted, so nobody can answer it. Send the prompt with ${COMMAND} run instead.`,
			)
		case "Failed":
			return yield* new CliFailure({ message: ending.message, exitCode: ending.exitCode })
	}
})

const resolveDefaultModel = (client: CheckfuClient): Effect.Effect<string, CliFailure> =>
	Effect.gen(function* () {
		const page = yield* client.api.models
			.list({ query: { limit: 1 } })
			.pipe(Effect.mapError(formatClientError))
		const model = page.data[0]
		if (model === undefined) {
			return yield* failure(
				`No models are available in this workspace. Configure a provider key, then run ${COMMAND} models list to check which models you can use.`,
			)
		}
		return model.id
	})

type NamedAgent = { readonly id: string; readonly modelId: string; readonly version: number }

/** The agents an exact name matches, or failing that the ones it matches ignoring case and edges. */
const findAgentsByName = (client: CheckfuClient, name: string) =>
	Effect.gen(function* () {
		const target = name.trim().toLowerCase()
		const exact: Array<NamedAgent> = []
		const loose: Array<NamedAgent> = []
		const seen = new Set<string>()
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
				const agent = { id: entry.id, modelId: entry.model.id, version: entry.version }
				if (entry.name === name) {
					exact.push(agent)
				} else if (entry.name.trim().toLowerCase() === target) {
					loose.push(agent)
				}
			}
			if (response.next_page === null) {
				return exact.length > 0 ? exact : loose
			}
			if (seen.has(response.next_page)) {
				break
			}
			page = response.next_page
			seen.add(page)
		}
		return yield* usageError(
			`Could not finish searching for agents named ${name}. Pass --agent with the Agent ID.`,
		)
	})

const uniqueAgent = (client: CheckfuClient, name: string) =>
	Effect.gen(function* () {
		const matches = yield* findAgentsByName(client, name)
		const [only, ...others] = matches
		if (only !== undefined && others.length === 0) {
			return only
		}
		if (only !== undefined) {
			return yield* usageError(
				`${matches.length} agents are named ${name}: ${matches.map((agent) => agent.id).join(", ")}. Pass --agent with one of these ids.`,
			)
		}
		return undefined
	})

/** A named agent must exist and be the only one of that name; only the default agent is created when missing. */
const resolveOrCreateAgent = (
	client: CheckfuClient,
	options: {
		readonly agentName: string | undefined
		readonly model: string | undefined
	},
) =>
	Effect.gen(function* () {
		const name = options.agentName ?? DEFAULT_AGENT_NAME
		const found = yield* uniqueAgent(client, name)
		if (found !== undefined) {
			return found
		}
		if (options.agentName !== undefined) {
			return yield* notFound(
				`No agent is named ${name}. List agents with \`${COMMAND} agents list\`, or create one with \`${COMMAND} agents create --name ${JSON.stringify(name)} --model <model-id>\`.`,
			)
		}
		const targetModel = options.model ?? (yield* resolveDefaultModel(client))
		const idempotencyKey = yield* client.generateIdempotencyKey
		const created = yield* client.api.agents
			.create({
				headers: { "idempotency-key": idempotencyKey },
				payload: {
					name,
					model: targetModel,
					if_name_exists: "fail",
				},
			})
			.pipe(
				Effect.catchIf(
					(error) => isApiErrorEnvelope(error) && error.error.code === ERROR_CODES.agentNameTaken,
					() => Effect.succeed(null),
				),
				Effect.mapError(formatClientError),
			)
		if (created === null) {
			const winner = yield* uniqueAgent(client, name)
			if (winner === undefined) {
				return yield* failure(
					"Another command created the default agent, but it is no longer available. Run the command again.",
				)
			}
			return winner
		}
		return {
			id: created.id,
			modelId: created.model.id,
			version: created.version,
		}
	})

const selectAgent = (
	client: CheckfuClient,
	given: string | undefined,
	model: string | undefined,
): Effect.Effect<{ agent: CreateSessionBody["agent"]; saved?: NamedAgent }, CliFailure> =>
	Effect.gen(function* () {
		if (given?.startsWith("{")) {
			const { value } = yield* parseJsonOrYamlDocument(given, "--agent")
			return { agent: yield* decodePayload(CreateSessionBody.fields.agent, value, "--agent") }
		}
		if (given?.startsWith(AGENT_ID_PREFIX)) {
			return { agent: given }
		}
		const saved = yield* resolveOrCreateAgent(client, { agentName: given, model })
		return { agent: saved.id, saved }
	})

const readSelection = (client: CheckfuClient, agent: Exclude<CreateSessionBody["agent"], string>) =>
	Effect.gen(function* () {
		const agent_id = yield* decodePayload(AgentId, agent.id, "--agent")
		const version =
			agent.profile === undefined
				? agent.version
				: (yield* client.api.agents
						.getProfile({ params: { agent_id, name: agent.profile } })
						.pipe(Effect.mapError(formatClientError))).version
		const saved = yield* client.api.agents
			.get({ params: { agent_id }, query: version === undefined ? {} : { version } })
			.pipe(Effect.mapError(formatClientError))
		return { modelId: saved.model.id, version: saved.version }
	})

const resolveSessionAgent = (
	client: CheckfuClient,
	given: string | undefined,
	model: string | undefined,
): Effect.Effect<{ agent: CreateSessionBody["agent"]; aliasVersion?: number }, CliFailure> =>
	Effect.gen(function* () {
		const selected = yield* selectAgent(client, given, model)
		const { agent } = selected
		if (model === undefined) {
			return { agent }
		}
		const ref = typeof agent === "string" ? { type: "agent" as const, id: agent } : agent
		if (!isWorkspaceModelAlias(model)) {
			return { agent: { ...ref, overrides: { ...ref.overrides, model } } }
		}
		// Only the saved agent can name a workspace alias. Traffic rules and profiles can change before the session opens.
		const saved = selected.saved ?? (yield* readSelection(client, ref))
		if (saved.modelId !== model) {
			return yield* usageError(
				`This agent does not use ${model}. Set ${model} on the agent or pass a concrete model ID with --model.`,
			)
		}
		if (typeof agent === "string" || agent.overrides?.model === undefined) {
			return { agent, aliasVersion: saved.version }
		}
		const { model: _model, ...overrides } = agent.overrides
		return { agent: { ...agent, overrides }, aliasVersion: saved.version }
	})

/** The session the prompt goes to: the one named, or a new one. */
const openSession = ({
	agentRaw,
	environmentId,
	sessionRaw,
	model,
}: {
	readonly agentRaw: string | undefined
	readonly environmentId: string | undefined
	readonly sessionRaw: string | undefined
	readonly model: string | undefined
}) =>
	Effect.gen(function* () {
		const client = yield* getClient
		if (sessionRaw !== undefined) {
			const sessionId = yield* decodePayload(SessionId, sessionRaw, "--session")
			if (model !== undefined) {
				const existingSession = yield* client.api.sessions
					.get({ params: { session_id: sessionId } })
					.pipe(Effect.mapError(formatClientError))
				const currentModel =
					existingSession.runtime?.model.id ??
					existingSession.overrides?.model?.id ??
					existingSession.agent.model.id
				if (model !== currentModel) {
					yield* client.api.sessions
						.selectRuntime({
							params: { session_id: sessionId },
							payload: { model },
						})
						.pipe(Effect.mapError(formatClientError))
				}
			}
			return { client, sessionId }
		}
		const { agent: sessionAgent, aliasVersion } = yield* resolveSessionAgent(
			client,
			agentRaw,
			model,
		)
		const sessionKey = yield* client.generateIdempotencyKey
		const session = yield* client.api.sessions
			.create({
				headers: { "idempotency-key": sessionKey },
				payload: {
					agent: sessionAgent,
					...(environmentId === undefined ? {} : { environment_id: environmentId }),
				},
			})
			.pipe(
				Effect.mapError((error) => {
					const failure = formatClientError(error)
					if (
						agentRaw?.startsWith(AGENT_ID_PREFIX) &&
						isApiErrorEnvelope(error) &&
						error.error.type === "not_found_error" &&
						"resource_id" in error.error &&
						error.error.resource_id === agentRaw
					) {
						return notFound(
							`${failure.message} Values starting with agent_ are treated as IDs. For a name, run ${COMMAND} agents list --name "NAME" and pass the returned ID to --agent.`,
						)
					}
					return failure
				}),
			)
		if (aliasVersion !== undefined && session.agent.version !== aliasVersion) {
			return yield* new CliFailure({
				exitCode: CONFLICT_EXIT_CODE,
				message: `Session ${session.id} selected agent version ${session.agent.version}. Only version ${aliasVersion} was checked for ${model}. No prompt was sent. Choose a concrete model with --model or check the agent version.`,
			})
		}
		return { client, sessionId: session.id }
	})

const executeRun = (
	client: CheckfuClient,
	sessionId: SessionId,
	prompt: string,
	timeoutSeconds: number,
	left: Duration.Duration,
	isNewSession: boolean,
): Effect.Effect<SessionRunResource, CliFailure> => {
	const advice = `The prompt may still be running. Check \`checkfu sessions:runs list --session-id ${sessionId}\` before retrying.`
	const failed = (error: Parameters<typeof formatClientError>[0]) => {
		if (!HttpClientError.isHttpClientError(error) || !isLostConnection(error.reason)) {
			return formatClientError(error)
		}
		return networkFailure(`${unansweredMessage(error.reason, true)} ${advice}`)
	}
	return Effect.gen(function* () {
		const idempotencyKey = yield* client.generateIdempotencyKey
		let run = yield* client.api.sessions
			.createRun({
				params: { session_id: sessionId },
				headers: { "idempotency-key": idempotencyKey },
				payload: {
					prompt,
					wait: true,
					timeout_ms: Math.max(100, Math.min(MAX_RUN_WAIT_MS, Math.floor(Duration.toMillis(left)))),
				},
			})
			.pipe(
				saysItsOwnStop,
				Effect.mapError((error) => {
					const failure = failed(error)
					const atGateway = isGatewayError(error)
					const unread = isUnreadWrite(error)
					if (!isNewSession || !(atGateway || unread || isApiErrorEnvelope(error))) {
						return failure
					}
					// Without the ID, running the command again would leave this session behind and open another.
					const unsure =
						atGateway ||
						unread ||
						(isApiErrorEnvelope(error) &&
							(error.error.type === "internal_error" || error.error.type === "service_unavailable"))
					const next = unsure
						? advice
						: `Session ${sessionId} was created for this run. To use it, run \`${COMMAND} run --session ${sessionId}\` with the prompt.`
					return new CliFailure({
						message: `${failure.message} ${next}`,
						// Exit code 7 tells a script to run the command again, which would open another session.
						exitCode:
							isApiErrorEnvelope(error) && error.error.type === "rate_limit_error"
								? CONFLICT_EXIT_CODE
								: failure.exitCode,
						...(failure.server === undefined ? {} : { server: failure.server }),
					})
				}),
			)
		while (!isSettled(run) && !run.held_by) {
			yield* Effect.sleep(Duration.millis(POLL_INTERVAL_MS))
			const polled = yield* client.api.sessions
				.getRun({ params: { session_id: sessionId, run_id: run.id } })
				.pipe(
					Effect.catchIf(isGatewayError, () => Effect.succeed(null)),
					Effect.mapError((error) =>
						isApiErrorEnvelope(error) &&
						"resource_id" in error.error &&
						error.error.resource_id === run.id
							? failure(
									`The message was taken back or dropped from the queue of session ${sessionId} before its run started, so there is no run. To run it, send the prompt again.`,
								)
							: failed(error),
					),
				)
			if (polled !== null) {
				run = polled
			}
		}
		return run
	}).pipe(
		Effect.timeoutOrElse({
			duration: left,
			orElse: () =>
				networkFailure(
					`Session ${sessionId} did not settle within ${timeoutSeconds} seconds. ${advice}`,
				),
		}),
		Effect.onInterrupt(() => Console.error(`Stopped waiting. ${advice}`)),
	)
}

export const runCommand = Command.make("run", runFlags, (input) =>
	Effect.gen(function* () {
		const prompt = input.prompt
		if (prompt.trim().length === 0) {
			return yield* usageError("Prompt must not be empty.")
		}
		if (prompt === "-") {
			return yield* usageError(
				'`checkfu run` does not read stdin. Pass the text as the argument, such as checkfu run "$(cat prompt.md)".',
			)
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
		const model = yield* optionalTrimmed(input.model, "--model")

		if (sessionRaw !== undefined && (agentRaw !== undefined || environmentId !== undefined)) {
			return yield* usageError("Cannot combine --session with --agent or --environment.")
		}

		const [spent, { client, sessionId }] = yield* openSession({
			agentRaw,
			environmentId,
			sessionRaw,
			model,
		}).pipe(
			Effect.timed,
			Effect.timeoutOrElse({
				duration: Duration.seconds(timeoutSeconds),
				orElse: () =>
					networkFailure(
						`The server did not answer within ${timeoutSeconds} seconds. The prompt was not sent.`,
					),
			}),
		)

		const settled = yield* executeRun(
			client,
			sessionId,
			prompt,
			timeoutSeconds,
			Duration.subtract(Duration.seconds(timeoutSeconds), spent),
			sessionRaw === undefined,
		)

		const root = yield* RootCommand
		const stdio = yield* Stdio.Stdio
		const isTerminal = yield* stdio.stdoutIsTerminal
		const wantRawText =
			Option.isNone(root.transform) &&
			(root.format === "raw" ||
				(root.rawOutput && root.format === "auto") ||
				(root.format === "auto" && isTerminal))

		const ending = runEnding(settled, true)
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
		yield* endWithRun(settled)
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
		{
			command: `${COMMAND} run --agent '{"type":"agent","id":"agent_123","profile":"stable"}' "List open tasks"`,
			description: "Run the version that an agent's profile selects",
		},
	]),
)
