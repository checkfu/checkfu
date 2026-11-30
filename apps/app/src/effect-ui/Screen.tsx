import * as stylex from "@stylexjs/stylex"
import { Effect, Fiber, Layer } from "effect"
import { useCallback } from "react"

const styles = stylex.create({ host: { display: "contents" } })

// The existing router owns this host until its remaining screens have moved to Effect UI.
export function EffectScreen({
	mount,
}: {
	readonly mount: (element: HTMLElement) => Layer.Layer<never>
}) {
	const ref = useCallback(
		(element: HTMLDivElement | null) => {
			if (element === null) {
				return
			}
			const fiber = Effect.runFork(Layer.launch(mount(element)))
			return () => {
				Effect.runFork(Fiber.interrupt(fiber))
			}
		},
		[mount],
	)
	return <div ref={ref} {...stylex.props(styles.host)} />
}
