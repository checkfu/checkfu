import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { TRACE_SAMPLING_RATE } from "../../src/Compatibility.ts"
import { ConnectionLive } from "../../src/Connection/Connection.do.ts"
import { CustodyCipherLive, vaultEncryptionEnv } from "../../src/Connection/CustodyCipherLive.ts"
import { mcpLocalRuntimeEnv } from "../../src/Connection/McpDestination.ts"
import { SessionHostWorker } from "../../src/Harness/SessionHost.ts"
import {
	SESSION_HOST_WORKER_PROPS,
	sessionHostRoutes,
} from "../../src/Harness/SessionHostWorker.ts"
import { piHarnessAiBindingProps } from "../../src/Pi/PiModels.ts"
import { PiSessionLive } from "../../src/Pi/PiSession.do.ts"
import { SandboxError, Sandboxes } from "../../src/Sandbox/Sandboxes.ts"
import { SelfHostedSandboxesLive } from "../../src/SelfHosted/SelfHostedSandboxes.ts"
import { turnTelemetryWorkerEnv } from "../../src/Sqlite/TurnTelemetry.ts"
import { SessionWorkspaceLive } from "../../src/Workspace/SessionWorkspace.do.ts"

const NoopSandboxes = Layer.succeed(Sandboxes, {
	open: () =>
		Effect.fail(new SandboxError({ message: "Containers are disabled in TurnBudgetFixture." })),
	remove: () => Effect.void,
})

const turnBudgetSessionHostImplementation = sessionHostRoutes().pipe(
	Effect.provide(
		Layer.mergeAll(
			Layer.provideMerge(
				PiSessionLive,
				Layer.provide(SessionWorkspaceLive, [NoopSandboxes, SelfHostedSandboxesLive]),
			),
			Cloudflare.Telemetry({ headSamplingRate: TRACE_SAMPLING_RATE }),
		).pipe(Layer.provideMerge(ConnectionLive), Layer.provide(CustodyCipherLive)),
	),
)

export default SessionHostWorker.make(
	Effect.gen(function* () {
		const aiProps = yield* piHarnessAiBindingProps
		return {
			...SESSION_HOST_WORKER_PROPS,
			main: import.meta.url,
			...aiProps,
			env: {
				...aiProps.env,
				...(yield* mcpLocalRuntimeEnv),
				...(yield* turnTelemetryWorkerEnv),
				...(yield* vaultEncryptionEnv),
			},
		}
	}),
	turnBudgetSessionHostImplementation,
)
