import * as Effect from "effect/Effect"
import type { EnvironmentServiceStatus } from "@checkfu/sdk/Schemas"
import { isObjectUpdating, orDieObjectUpdating } from "../Placement.ts"
import type { MachineStatus } from "./WorkspaceShapes.ts"

/** What a workspace still on v0.0.9 tells of its machine. */
interface WorkspaceObjectV009<R> {
	readonly serviceStatus: (
		sessionId: string,
	) => Effect.Effect<ReadonlyArray<EnvironmentServiceStatus>, never, R>
}

/**
 * Asks a workspace what its machine is doing. One still on v0.0.9 knows only its services: its
 * machine is then unknown and does not count as working, or a caller would wait for hours for an
 * end that nothing reports.
 */
export const readMachineStatus = <E, R>(
	workspace: {
		readonly machineStatus: (sessionId: string) => Effect.Effect<MachineStatus, E, R>
	} & Partial<WorkspaceObjectV009<R>>,
	sessionId: string,
): Effect.Effect<MachineStatus, never, R> =>
	orDieObjectUpdating(workspace.machineStatus(sessionId)).pipe(
		Effect.catchDefect((defect) =>
			isObjectUpdating(defect)
				? (workspace.serviceStatus?.(sessionId) ?? Effect.succeed([])).pipe(
						Effect.catchDefect(() => Effect.succeed([])),
						Effect.map((services) => ({
							services,
							machine: { state: "unreadable" as const },
							working: false,
						})),
					)
				: Effect.die(defect),
		),
	)
