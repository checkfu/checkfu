import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { Effect } from "effect"
import { ApiError, isSignedOut } from "../api.ts"
import { checkWorkspaceMounts } from "../effect-ui/WorkspaceData.ts"
import { sessionWrites } from "../resource-writes-api.ts"
import { startFailureMessage } from "../session-errors.ts"
import type { SessionStartAttempt } from "./NewSession.ts"

export const startSession = ({ key, body, retry }: SessionStartAttempt) =>
	Effect.gen(function* () {
		if (!retry) {
			const currentSkills = new Set(
				(body.resources ?? []).flatMap((resource) =>
					resource.type === "skill" && resource.version === undefined ? [resource.artifact_id] : [],
				),
			)
			const mounts = yield* checkWorkspaceMounts(
				Array.from(currentSkills, (id) => ({ kind: "skill", id })),
			)
			if (mounts.some(({ result }) => result._tag !== "Active")) {
				return { _tag: "MountsChanged" } as const
			}
		}
		return yield* Effect.promise(async () => {
			try {
				const session = await sessionWrites.create(body, key)
				return { _tag: "Saved", id: session.id } as const
			} catch (error) {
				const status = error instanceof ApiError ? error.status : 0
				const code = error instanceof ApiError ? (error.code ?? null) : null
				return {
					_tag: "Failed",
					message: startFailureMessage(error),
					status,
					code,
					signedOut: isSignedOut(error),
					clear:
						status === 404 || (status === 400 && code === ERROR_CODES.machineCredentialInvalid),
				} as const
			}
		})
	})
