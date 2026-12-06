import { RepositoryCheckout } from "@checkfu/domain/Session/SessionResource"
import { EnvironmentConfig, RepositoryAccess } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { MachineCredentialBinding } from "./MachineCredentials.ts"

export const TurnToken = Schema.Struct({ turn: Schema.Finite })
export type TurnToken = typeof TurnToken.Type

export const RepositoryMount = Schema.Struct({
	id: Schema.String,
	url: Schema.String,
	mount_path: Schema.String,
	checkout: Schema.NullOr(RepositoryCheckout),
	access: RepositoryAccess,
	requires_token: Schema.optionalKey(Schema.Literal(true)),
})
export type RepositoryMount = typeof RepositoryMount.Type

export interface WorkspaceEnvironment {
	readonly turn: number
	readonly hosts: ReadonlyArray<string> | null
	readonly config?: EnvironmentConfig | null
	readonly environment_id?: string
}

export const pinWorkspaceEnvironment = (
	previous: WorkspaceEnvironment | undefined,
	token: TurnToken,
	hosts: ReadonlyArray<string> | null,
	config: EnvironmentConfig | null | undefined,
	environmentId?: string,
): WorkspaceEnvironment =>
	previous?.turn === token.turn
		? previous
		: {
				turn: token.turn,
				hosts,
				...(config === undefined ? {} : { config }),
				...(environmentId === undefined ? {} : { environment_id: environmentId }),
			}

export const WorkspacePreparation = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		environment_config: Schema.optionalKey(Schema.NullOr(EnvironmentConfig)),
		machine_credentials: Schema.optionalKey(Schema.Array(MachineCredentialBinding)),
	}),
	Schema.Struct({ ok: Schema.Literal(false), resource_id: Schema.String, message: Schema.String }),
	Schema.Struct({ ok: Schema.Literal(false), interrupted: Schema.Literal(true) }),
	Schema.Struct({ ok: Schema.Literal(false), credentials_unavailable: Schema.Literal(true) }),
])
export type WorkspacePreparation = typeof WorkspacePreparation.Type
