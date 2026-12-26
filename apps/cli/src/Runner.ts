import * as Cause from "effect/Cause"
import type * as Command from "effect/cli/Command"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import type * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Layer from "effect/Layer"
import * as Runtime from "effect/Runtime"
import { runCli } from "./Cli.ts"
import { INTERRUPTED_EXIT_CODE, isCliFailure, stoppedWriteMessage } from "./Errors.ts"
import { SigintCoordinator, UnansweredWrites, makeSigintController } from "./Signals.ts"
import { escapeTerminalControlCharacters } from "./TerminalOutput.ts"
import * as TypedLines from "./TypedLines.ts"

const releaseStdin = () => {
	process.stdin.pause()
	if (typeof process.stdin.unref === "function") {
		process.stdin.unref()
	}
}

export const startCli = (
	platform: Layer.Layer<Command.Environment | HttpClient.HttpClient | SecureRandom.SecureRandom>,
	program: ReturnType<typeof runCli> = runCli(),
) => {
	const sigintController = makeSigintController()
	const unanswered = new Set<HttpClientRequest.HttpClientRequest>()
	const layer = Layer.mergeAll(
		TypedLines.layer.pipe(Layer.provideMerge(platform)),
		Layer.succeed(SigintCoordinator, sigintController),
		Layer.succeed(UnansweredWrites, unanswered),
	)

	const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
		let exitSignalCode: number | undefined

		const stop = (code: number) => {
			exitSignalCode = code
			for (const request of unanswered) {
				process.stderr.write(`${escapeTerminalControlCharacters(stoppedWriteMessage(request))}\n`)
			}
			unanswered.clear()
			fiber.interruptUnsafe(fiber.id)
		}

		const onSigint = () => {
			if (sigintController.handleSigint()) {
				return
			}
			stop(INTERRUPTED_EXIT_CODE)
		}

		const onSigterm = () => stop(143)

		fiber.addObserver((exit) => {
			process.removeListener("SIGINT", onSigint)
			process.removeListener("SIGTERM", onSigterm)
			releaseStdin()
			if (exit._tag === "Failure" && exitSignalCode === undefined) {
				const hasDefect = Cause.hasDies(exit.cause)
				const hasUnreportedFailure =
					Cause.hasFails(exit.cause) &&
					!exit.cause.reasons.some((reason) => reason._tag === "Fail" && isCliFailure(reason.error))
				if (hasDefect || hasUnreportedFailure) {
					process.stderr.write(`${escapeTerminalControlCharacters(Cause.pretty(exit.cause))}\n`)
				}
			}
			teardown(exit, (code) => {
				releaseStdin()
				const finalCode = exitSignalCode ?? code
				if (finalCode !== 0) {
					process.exit(finalCode)
				}
			})
		})

		process.on("SIGINT", onSigint)
		process.on("SIGTERM", onSigterm)
	})

	runMain(program.pipe(Effect.provide(layer)), {
		disableErrorReporting: true,
	})
}
