import type { SessionRunResource } from "@checkfu/sdk/Api"
import { AGENT_HARNESSES, DEFAULT_AGENT_HARNESS, isAgentHarness } from "@checkfu/sdk/AgentInput"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { SessionId } from "@checkfu/sdk/Schemas"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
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
	isApiErrorEnvelope,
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
const MAX_RUN_WAIT_MS = 120_000

const DEFAULT_MODEL_BY_HARNESS = {
	pi: "claude-sonnet-5-5",
} as const satisfies Record<AgentHarness, string>

const runFlags = {
	prompt: Argument.String("prompt").pipe(Argument.withDescription("Prompt to send to the agent")),
	agent: Flag.String("agent").pipe(
		Flag.withMetavar("ID|NAME"),
		Flag.withDescription(
			"Agent ID or existing name. Values starting with agent_ are always IDs. Omitting this flag reuses or creates the default agent.",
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

/** How a settled run ends the command: a reply, a wait for an answer, or a turn that did not finish. */
type RunEnding =
	| { readonly _tag: "Replied" }
	| { readonly _tag: "Paused" }
	| { readonly _tag: "Failed"; readonly message: string; readonly exitCode: number }

const runEnding = (run: SessionRunResource): RunEnding => {
	switch (run.status) {
		case "completed":
			return { _tag: "Replied" }
		case "requires_action":
			return { _tag: "Paused" }
		default: {
			const reason = run.stop_reason === null ? "" : ` (${run.stop_reason.type})`
			return run.error === null
				? {
						_tag: "Failed",
						message: `Session ${run.session_id} run ${run.id} ended ${run.status}${reason}.`,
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

const isSettled = (run: SessionRunResource) => run.status !== "queued" && run.status !== "running"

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
				const agent = { id: entry.id, harness: entry.harness, modelId: entry.model.id }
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

const executeRun = (
	client: CheckfuClient,
	sessionId: SessionId,
	prompt: string,
	timeoutSeconds: number,
): Effect.Effect<SessionRunResource, CliFailure> =>
	Effect.gen(function* () {
		const idempotencyKey = yield* client.generateIdempotencyKey
		let run = yield* client.api.sessions
			.createRun({
				params: { session_id: sessionId },
				headers: { "idempotency-key": idempotencyKey },
				payload: {
					prompt,
					wait: true,
					timeout_ms: Math.max(100, Math.min(MAX_RUN_WAIT_MS, timeoutSeconds * 1000)),
				},
			})
			.pipe(Effect.mapError(formatClientError))
		while (!isSettled(run)) {
			yield* Effect.sleep(Duration.millis(POLL_INTERVAL_MS))
			const polled = yield* client.api.sessions
				.getRun({ params: { session_id: sessionId, run_id: run.id } })
				.pipe(
					Effect.catchIf(isGatewayError, () => Effect.succeed(null)),
					Effect.mapError(formatClientError),
				)
			if (polled !== null) {
				run = polled
			}
		}
		return run
	}).pipe(
		Effect.timeoutOrElse({
			duration: Duration.seconds(timeoutSeconds),
			orElse: () =>
				networkFailure(
					`Session ${sessionId} did not settle within ${timeoutSeconds} seconds. The prompt may still be running. Check \`checkfu sessions:runs list --session-id ${sessionId}\` before retrying.`,
				),
		}),
	)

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
						harness: existingSession.runtime?.harness ?? existingSession.agent.harness,
						modelId:
							existingSession.runtime?.model.id ??
							existingSession.overrides?.model?.id ??
							existingSession.agent.model.id,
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
