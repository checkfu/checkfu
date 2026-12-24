import * as Effect from "effect/Effect"
import { reject } from "./HttpHelpers.ts"

/**
 * Refuses a backup model that no key would run. Backups run on the agent's own credential or on the
 * deployment's keys, never on another saved credential.
 */
export const requireBackupKey = (
	backup: { readonly id: string; readonly provider: string | undefined },
	hasCredential: boolean,
	configuredProviders: ReadonlySet<string>,
) =>
	hasCredential || backup.provider === undefined || configuredProviders.has(backup.provider)
		? Effect.void
		: reject(
				400,
				`Fallback model "${backup.id}" could not run: this deployment has no key for ${backup.provider}. Add one, or choose a model GET /v1/models lists as usable.`,
			)
