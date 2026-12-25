import type * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Terminal from "effect/Terminal"
import { createInterface } from "node:readline"

const openEditor = Effect.gen(function* () {
	const lines = yield* Queue.unbounded<string, Cause.Done>()
	yield* Effect.acquireRelease(
		Effect.sync(() => {
			const editor = createInterface({
				input: process.stdin,
				// stdout may be redirected, and holds only what the command prints
				output: process.stderr,
				terminal: true,
				prompt: "",
			})
			editor.on("line", (line) => Queue.offerUnsafe(lines, line))
			editor.once("close", () => Queue.endUnsafe(lines))
			// While it edits, the terminal sends Ctrl-C as a key and not as a signal.
			editor.on("SIGINT", () => process.emit("SIGINT", "SIGINT"))
			return editor
		}),
		(editor) => Effect.sync(() => editor.close()),
	)
	return lines
})

/**
 * The platform's terminal, with typed lines read through readline's editor. The terminal's own line
 * mode silently drops a line longer than 1,024 bytes on macOS (4,096 on Linux). The editor stays
 * open until the layer closes, so that text typed or pasted between two reads is kept.
 */
export const layer = Layer.effect(
	Terminal.Terminal,
	Effect.gen(function* () {
		const terminal = yield* Terminal.Terminal
		const scope = yield* Effect.scope
		const editor = yield* Effect.cached(Scope.provide(openEditor, scope))
		return Terminal.make({
			...terminal,
			readLine: Effect.suspend(() =>
				process.stdin.isTTY && process.stderr.isTTY
					? Effect.flatMap(editor, Queue.take).pipe(Effect.mapError(() => new Terminal.QuitError()))
					: terminal.readLine,
			),
		})
	}),
)
