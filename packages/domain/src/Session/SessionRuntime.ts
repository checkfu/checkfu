import type { SessionRuntime } from "@checkfu/sdk/Schemas"
export { SessionRuntime, SessionRuntimeSelection } from "@checkfu/sdk/Schemas"

export const sameSessionRuntime = (
	left: SessionRuntime | undefined,
	right: SessionRuntime | undefined,
) =>
	left?.generation === right?.generation &&
	left?.harness === right?.harness &&
	left?.model.id === right?.model.id
