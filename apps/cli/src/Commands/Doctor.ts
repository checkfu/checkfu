import { DEPLOY_CONFIG_REQUIREMENTS } from "@checkfu/pi/config-manifest"
import { RELEASE_VERSION } from "@checkfu/sdk/Api"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Clock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import { readServerHealth, resolveApiKey, resolveBaseUrl, verifyApiKey } from "../Client.ts"
import type { CheckfuClient } from "../Client.ts"
import {
	failure,
	formatClientError,
	usageError,
	isApiErrorEnvelope,
	apiErrorStatus,
} from "../Errors.ts"
import { COMMAND } from "../Invocation.ts"
import { RootCommand, getClient, renderOutput } from "../RootCommand.ts"
import { activeConnection } from "../SavedConnection.ts"

interface ProbeReport {
	readonly status: "ok" | "failed" | "timed_out"
	readonly model: string
	readonly duration_ms: number
	readonly stop_reason?: string
	readonly error_type?: string
	readonly error_message?: string
	readonly workspace_commits?: number
}

const PROBE_FILE = "checkfu-doctor-probe.txt"
const NOT_SAVED =
	"The probe session's workspace recorded no commit, so saves are not reaching its history."

interface ModelReport {
	readonly status: "ready" | "unconfigured" | "unreachable" | "ok" | "failed" | "timed_out"
	readonly sample_models: ReadonlyArray<string>
	readonly error_message?: string
	readonly probe?: ProbeReport
}

const doctorFlags = {
	probe: Flag.Boolean("probe").pipe(
		Flag.withDefault(false),
		Flag.withDescription("Run a live no-op turn and clean up temporary resources"),
	),
	model: Flag.String("model").pipe(
		Flag.withMetavar("MODEL"),
		Flag.withDescription("Model ID to use with --probe (defaults to the first runnable model)"),
		Flag.optional,
	),
	workspace: Flag.Boolean("workspace").pipe(
		Flag.withDefault(false),
		Flag.withDescription(
			"With --probe, have the probe session write a file and require its workspace to save a commit",
		),
	),
	timeout: Flag.Int("timeout").pipe(
		Flag.withDefault(90),
		Flag.withMetavar("SECONDS"),
		Flag.withDescription("Timeout in seconds when --probe is set (default: 90)"),
	),
}

const runProbe = (
	client: CheckfuClient,
	model: string,
	timeoutSeconds: number,
	workspace: boolean,
) =>
	Effect.gen(function* () {
		const startedAt = yield* Clock.currentTimeMillis
		const stamp = String(startedAt)
		const outstanding: Array<string> = []
		const cleanup = <A, E>(resource: string, release: Effect.Effect<A, E>) =>
			Effect.gen(function* () {
				const result = yield* release.pipe(Effect.timeout("2 seconds"), Effect.result)
				if (
					Result.isFailure(result) &&
					!(isApiErrorEnvelope(result.failure) && apiErrorStatus(result.failure) === 404)
				) {
					outstanding.push(resource)
				}
			})
		const report = yield* Effect.scoped(
			Effect.gen(function* () {
				const env = yield* Effect.acquireRelease(
					client.api.environments
						.create({
							headers: {},
							payload: { name: `doctor-probe-${stamp}` },
						})
						.pipe(Effect.mapError(formatClientError)),
					({ id }) =>
						cleanup(
							"environment " + id,
							client.api.environments.delete({ params: { environment_id: id } }),
						),
				)

				const agent = yield* Effect.acquireRelease(
					client.api.agents
						.create({
							headers: {},
							payload: {
								name: `doctor-probe-${stamp}`,
								model,
							},
						})
						.pipe(Effect.mapError(formatClientError)),
					({ id }) =>
						cleanup(
							"agent " + id,
							client.api.agents.archive({ params: { agent_id: id }, query: {} }),
						),
				)

				const session = yield* Effect.acquireRelease(
					client.api.sessions
						.create({
							headers: {},
							payload: {
								agent: agent.id,
								environment_id: env.id,
								title: "Doctor probe",
								initial_events: [
									{
										type: "user.message",
										content: [
											{
												type: "text",
												text: workspace
													? `Run \`echo ok > ${PROBE_FILE}\` in the workspace, then reply with OK.`
													: "Reply with OK.",
											},
										],
									},
								],
							},
						})
						.pipe(Effect.mapError(formatClientError)),
					({ id }) =>
						cleanup("session " + id, client.api.sessions.delete({ params: { session_id: id } })),
				)

				const settled = yield* client.api.sessions.get({ params: { session_id: session.id } }).pipe(
					Effect.mapError(formatClientError),
					Effect.filterOrFail(
						(current) => current.status === "idle" || current.status === "terminated",
						() => "still_running" as const,
					),
					Effect.retry({
						while: (err) => err === "still_running",
						schedule: Schedule.spaced("1 second"),
					}),
					Effect.timeoutOption(Duration.seconds(timeoutSeconds)),
				)

				const duration_ms = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt)
				if (Option.isNone(settled)) {
					const timedOut: ProbeReport = {
						status: "timed_out",
						model,
						duration_ms,
						error_message: `Probe did not finish within ${timeoutSeconds} seconds.`,
					}
					return timedOut
				}

				const events = yield* client.api.sessions
					.listEvents({
						params: { session_id: session.id },
						query: { limit: 100 },
					})
					.pipe(Effect.mapError(formatClientError))

				let lastError: { readonly type: string; readonly message: string } | undefined
				let lastStopReason: string | undefined
				let sawReply = false
				for (const event of events.data) {
					if (event.type === "session.error") {
						lastError = { type: event.error.type, message: event.error.message }
					} else if (event.type === "session.status_idle") {
						lastStopReason = event.stop_reason.type
					} else if (event.type === "agent.message") {
						sawReply = true
					}
				}

				const workspaceCommits = workspace
					? (yield* client.api.sessions
							.listWorkspaceCommits({ params: { session_id: session.id }, query: { limit: 1 } })
							.pipe(Effect.mapError(formatClientError))).data.length
					: undefined
				const replied =
					settled.value.status === "idle" &&
					lastError === undefined &&
					(lastStopReason === "end_turn" || sawReply)
				const ok = replied && workspaceCommits !== 0

				const outcome: ProbeReport = {
					status: ok ? "ok" : "failed",
					model,
					duration_ms,
					...(lastStopReason === undefined ? {} : { stop_reason: lastStopReason }),
					...(lastError === undefined
						? replied && workspaceCommits === 0
							? { error_message: NOT_SAVED }
							: {}
						: { error_type: lastError.type, error_message: lastError.message }),
					...(workspaceCommits === undefined ? {} : { workspace_commits: workspaceCommits }),
				}
				return outcome
			}).pipe(
				Effect.catch((error) =>
					Effect.map(Clock.currentTimeMillis, (now): ProbeReport => ({
						status: "failed",
						model,
						duration_ms: Math.max(0, now - startedAt),
						error_message:
							typeof error === "string"
								? error
								: error instanceof Error
									? error.message
									: "Probe failed.",
					})),
				),
			),
		)
		if (outstanding.length === 0) {
			return report
		}
		const warning = `Cleanup incomplete for ${outstanding.join(", ")}.`
		return {
			...report,
			status: report.status === "ok" ? ("failed" as const) : report.status,
			error_message:
				report.error_message === undefined ? warning : `${report.error_message} ${warning}`,
		}
	})

export const doctorCommand = Command.make("doctor", doctorFlags, (input) =>
	Effect.gen(function* () {
		if (Option.isSome(input.model) && !input.probe) {
			return yield* usageError("Pass --probe when specifying --model.")
		}
		if (input.workspace && !input.probe) {
			return yield* usageError("Pass --probe when specifying --workspace.")
		}
		if (input.timeout <= 0) {
			return yield* usageError("--timeout must be a positive number of seconds.")
		}
		const root = yield* RootCommand
		const baseUrl = yield* resolveBaseUrl(root.baseUrl, activeConnection)
		const apiKey = yield* resolveApiKey(baseUrl, activeConnection)
		yield* verifyApiKey(baseUrl, Redacted.value(apiKey))
		const health = yield* readServerHealth(baseUrl)
		const client = yield* getClient

		const credentialsResult = yield* client.api.provider_credentials
			.list({ query: { limit: 100 } })
			.pipe(
				Effect.map((page) => ({
					credentials: page.data.map(({ id, provider, display_name }) => ({
						id,
						provider,
						display_name,
					})),
					warning: undefined as string | undefined,
				})),
				Effect.catch((error) =>
					Effect.succeed({
						credentials: [] as ReadonlyArray<{
							readonly id: string
							readonly provider: string
							readonly display_name: string
						}>,
						warning: formatClientError(error).message,
					}),
				),
			)

		const listed = yield* Effect.result(client.api.models.list({ query: { limit: 5 } }))
		const sampleModels = Result.isFailure(listed) ? [] : listed.success.data.map(({ id }) => id)
		const probeModel = Option.getOrUndefined(input.model) ?? sampleModels[0]
		const probe =
			input.probe && Result.isSuccess(listed) && probeModel !== undefined
				? yield* runProbe(client, probeModel, input.timeout, input.workspace)
				: undefined
		const models: ModelReport = {
			status: Result.isFailure(listed)
				? "unreachable"
				: (probe?.status ?? (probeModel === undefined ? "unconfigured" : "ready")),
			sample_models: sampleModels,
			...(Result.isFailure(listed)
				? { error_message: formatClientError(listed.failure).message }
				: {}),
			...(probe === undefined ? {} : { probe }),
		}

		const report = {
			base_url: baseUrl,
			auth: "ok" as const,
			cli_version: RELEASE_VERSION,
			server_version: health.version,
			browser: health.browser,
			...(health.browser === "disabled"
				? {
						browser_note:
							"Sessions on this deployment get no browser, so browser tools refuse. Deploy with CHECKFU_BROWSER_ENABLED=true to turn it on.",
					}
				: {}),
			config: DEPLOY_CONFIG_REQUIREMENTS,
			provider_credentials: credentialsResult.credentials,
			...(credentialsResult.warning === undefined
				? {}
				: { provider_credentials_warning: credentialsResult.warning }),
			models,
		}
		yield* renderOutput(report)

		if (Result.isFailure(listed)) {
			return yield* failure(`Models could not be listed: ${models.error_message}`)
		}
		if (input.probe && probe === undefined) {
			return yield* failure(
				`The probe did not run: this deployment lists no model. Save a provider credential with \`${COMMAND} provider-credentials create\`, or name a model with --model.`,
			)
		}
		if (probe !== undefined && probe.status !== "ok") {
			return yield* failure(
				`The probe turn failed: ${probe.error_message ?? probe.error_type ?? probe.status}`,
			)
		}
	}),
).pipe(
	Command.withDescription(
		"Check deployment connectivity, saved provider credentials, and runnable models",
	),
	Command.withExamples([
		{
			command: `${COMMAND} doctor`,
			description: "Verify API auth, saved provider credentials, and runnable models",
		},
		{
			command: `${COMMAND} doctor --probe`,
			description: "Run a live no-op turn and clean up temporary resources",
		},
		{
			command: `${COMMAND} doctor --probe --workspace`,
			description: "Also check that a hosted session's workspace saves a commit",
		},
	]),
)
