import * as Domain from "@alchemy.run/domain"
import { CredentialSnapshot } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { Credential } from "./Credential.aggregate.ts"
import { StoredCredentialAuthText } from "./VaultTypes.ts"

const CredentialViewSnapshot = CredentialSnapshot.mapFields((fields) => ({
	...fields,
	auth: StoredCredentialAuthText,
	metadata: StoredResourceMetadata,
}))
export type CredentialViewSnapshot = typeof CredentialViewSnapshot.Type

export class CredentialView extends Domain.View("CredentialView", {
	from: [Credential],
	key: Credential,
	version: 3,
	state: Schema.NullOr(CredentialViewSnapshot),
	initial: null,
	evolve: {
		"vault_credential.created": (state, e, ctx) =>
			state !== null
				? state
				: {
						id: ctx.key.id,
						type: "vault_credential" as const,
						vault_id: e.vault_id,
						auth: e.auth,
						display_name: e.display_name,
						custody: "storing" as const,
						metadata: e.metadata,
						created_at: ctx.at,
						updated_at: ctx.at,
						archived_at: null,
					},
		"vault_credential.renamed": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						display_name: e.display_name === undefined ? state.display_name : e.display_name,
						metadata: e.metadata ?? state.metadata,
						updated_at: ctx.at,
					},
		"vault_credential.rotated": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"vault_credential.archived": (state, _e, ctx) =>
			state === null || state.archived_at
				? state
				: { ...state, custody: "erasing" as const, archived_at: ctx.at, updated_at: ctx.at },
		"vault_credential.secret_stored": (state) =>
			state === null || state.custody !== "storing"
				? state
				: { ...state, custody: "held" as const },
		"vault_credential.secret_erased": (state) =>
			state === null ? null : { ...state, custody: "erased" as const },
		"vault_credential.deleted": () => null,
	},
}) {}
