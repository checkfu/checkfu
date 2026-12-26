import { vaultWrites } from "../resource-writes-api.ts"
import type { JsonVaultCredential } from "@checkfu/sdk/client"
import { scopedCredentialAuth } from "@checkfu/sdk/CredentialRepresentation"
import { BEARER_SEND } from "@checkfu/sdk/CredentialTargetUrl"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { Command, Query, UiSchema } from "effect/ui"
import { Effect, Option, Redacted, Schema } from "effect"
import { ApiError, checkfu, errorMessage, isSignedOut } from "../api.ts"
import { canonicalServerUrl } from "../mcp-url.ts"
import { vaultCredentialWrites } from "../vault-credential-api.ts"
import { CollectionError, collectionError } from "./Collection.ts"

const VaultKey = { vaultId: Schema.String } as const
export const Vault = Schema.Struct({
	id: Schema.String,
	display_name: Schema.String,
	custody: Schema.Struct({ storing: Schema.Int, held: Schema.Int, erasing: Schema.Int }),
	created_at: Schema.String,
	updated_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
})
export type Vault = typeof Vault.Type

const DraftSend = Schema.Union([
	Schema.Struct({ type: Schema.Literal("header"), name: Schema.String, value: Schema.String }),
	Schema.Struct({
		type: Schema.Literal("basic"),
		username: Schema.String,
		password: Schema.String,
	}),
])
/** What the pages read of a send rule. The SDK's own schema would load its address checks with them. */
const ShownSend = Schema.Union([
	...DraftSend.members,
	Schema.Struct({ type: Schema.Literal("path_prefix"), prefix: Schema.String }),
	Schema.Struct({ type: Schema.Literal("query"), name: Schema.String }),
	Schema.Struct({
		type: Schema.Literal("jwt_bearer"),
		token_url: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({ type: Schema.Literal("client_credentials"), token_url: Schema.String }),
])
export const Custody = Schema.Literals(["storing", "held", "erasing", "erased"])
export const Credential = Schema.Struct({
	id: Schema.String,
	display_name: Schema.NullOr(Schema.String),
	custody: Custody,
	oauth: Schema.Boolean,
	environmentVariable: Schema.optionalKey(
		Schema.Struct({ name: Schema.String, hosts: Schema.Array(Schema.String) }),
	),
	auth: Schema.Struct({
		scope: Schema.Struct({
			match: Schema.Literals(["exact", "prefix"]),
			targets: Schema.Array(Schema.String),
		}),
		send: ShownSend,
	}),
	updated_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
})
export type Credential = typeof Credential.Type

export const credentialView = (entry: JsonVaultCredential): Credential => {
	const { scope, send } = scopedCredentialAuth(entry.auth)
	return {
		id: entry.id,
		display_name: entry.display_name,
		custody: entry.custody,
		oauth: entry.auth.type === "mcp_oauth" || entry.auth.type === "api_oauth",
		...(entry.auth.type === "environment_variable"
			? { environmentVariable: { name: entry.auth.name, hosts: entry.auth.allowed_hosts } }
			: {}),
		auth: { scope, send },
		updated_at: entry.updated_at,
		archived_at: entry.archived_at,
	}
}

export const owedBy = ({ custody, archived_at }: Vault) =>
	custody.erasing + (archived_at === null ? 0 : custody.held + custody.storing)

export const credentialErasing = (credential: Credential, vaultEnded: boolean) =>
	credential.custody === "erasing" ||
	(vaultEnded && ["held", "storing"].includes(credential.custody))

export class GetVault extends Query.Service<GetVault>()("dashboard/GetVault", {
	args: VaultKey,
	success: Vault,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ vaultId }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.vaults.retrieve(vaultId, signal),
			catch: collectionError,
		}),
	)
}

export class ListVaultCredentials extends Query.InfiniteService<ListVaultCredentials>()(
	"dashboard/ListVaultCredentials",
	{
		args: VaultKey,
		page: Schema.Struct({
			data: Schema.Array(Credential),
			cursor: Schema.NullOr(Schema.String),
			next_page: Schema.NullOr(Schema.String),
		}),
		items: (page) => page.data,
		key: (credential) => credential.id,
		cursor: Schema.String,
		next: ({ next_page: next }, pages) =>
			next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
				? Option.none()
				: Option.some(next),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ vaultId }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrUndefined(cursor)
				const list = await checkfu.vaults.credentials.list(vaultId, true, page, signal)
				return {
					data: list.data.map(credentialView),
					cursor: page ?? null,
					next_page: list.next_page,
				}
			},
			catch: collectionError,
		}),
	)
}

export class RefreshVault extends Command.Service<RefreshVault>()("dashboard/RefreshVault", {
	args: VaultKey,
	invalidates: (args) => [GetVault.entry(args), ListVaultCredentials.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CredentialDraft = UiSchema.TaggedEnum({
	Exact: { server: Schema.String, name: Schema.NullOr(Schema.String) },
	Prefix: {
		targets: Schema.Array(Schema.String),
		send: DraftSend,
		name: Schema.NullOr(Schema.String),
	},
	EnvironmentVariable: {
		variable: Schema.String,
		hosts: Schema.Array(Schema.String),
		send: DraftSend,
		name: Schema.NullOr(Schema.String),
	},
})
export type CredentialDraft = typeof CredentialDraft.Type
export const draftTarget = CredentialDraft.match({
	Exact: ({ server }) => canonicalServerUrl(server) ?? server,
	Prefix: ({ targets }) => targets.join(" "),
	EnvironmentVariable: ({ variable, hosts }) => `env:${variable}:${hosts.join(" ")}`,
})

const Action = UiSchema.TaggedEnum({
	ArchiveVault: {},
	DeleteVault: {},
	CreateCredential: {
		draft: CredentialDraft,
		token: Schema.Redacted(Schema.String),
		key: Schema.String,
		earlierUncertain: Schema.Boolean,
	},
	RotateCredential: {
		id: Schema.String,
		token: Schema.Redacted(Schema.String),
	},
	ArchiveCredential: { id: Schema.String },
	DeleteCredential: { id: Schema.String },
})
type Action = typeof Action.Type

type Operation = Action["_tag"]
const Operation = Schema.Literals([
	"ArchiveVault",
	"DeleteVault",
	"CreateCredential",
	"RotateCredential",
	"ArchiveCredential",
	"DeleteCredential",
])

export const Outcome = UiSchema.TaggedEnum({
	Completed: { action: Operation, custody: Schema.NullOr(Custody) },
	DeletedVault: {},
	Failed: {
		action: Operation,
		message: Schema.String,
		uncertain: Schema.Boolean,
		signedOut: Schema.Boolean,
	},
})

const complete = (action: Operation, custody: typeof Custody.Type | null = null) =>
	Outcome.Completed({ action, custody })

const credentialBody = (draft: CredentialDraft, token: string) => ({
	display_name: draft.name,
	auth: CredentialDraft.match(draft, {
		Exact: ({ server }) => ({
			type: "static_secret" as const,
			token,
			scope: { match: "exact" as const, targets: [server] as const },
			send: BEARER_SEND,
		}),
		Prefix: ({ targets, send }) => ({
			type: "static_secret" as const,
			token,
			scope: { match: "prefix" as const, targets },
			send,
		}),
		EnvironmentVariable: ({ variable, hosts, send }) => ({
			type: "environment_variable" as const,
			name: variable,
			allowed_hosts: hosts,
			token,
			send,
		}),
	}),
})

const execute = async (vaultId: string, action: Action): Promise<typeof Outcome.Type> => {
	switch (action._tag) {
		case "ArchiveVault": {
			const vault = await vaultWrites.archive(vaultId)
			return complete(action._tag, owedBy(vault) > 0 ? "erasing" : null)
		}
		case "DeleteVault":
			await vaultWrites.delete(vaultId)
			return Outcome.DeletedVault()
		case "CreateCredential":
			await vaultCredentialWrites.create(
				vaultId,
				credentialBody(action.draft, Redacted.value(action.token)),
				action.key,
			)
			return complete(action._tag)
		case "RotateCredential":
			await vaultCredentialWrites.update(vaultId, action.id, {
				token: Redacted.value(action.token),
			})
			return complete(action._tag)
		case "ArchiveCredential":
			return complete(
				action._tag,
				(await vaultCredentialWrites.archive(vaultId, action.id)).custody,
			)
		case "DeleteCredential":
			await vaultCredentialWrites.delete(vaultId, action.id)
			return complete(action._tag)
	}
}

const failed = (action: Action, error: unknown): typeof Outcome.Type => {
	const shouldExplain =
		action._tag === "CreateCredential" &&
		action.earlierUncertain &&
		error instanceof ApiError &&
		error.code === ERROR_CODES.credentialUrlTaken
	const explanation = shouldExplain
		? " An earlier attempt may already have created this credential with the token sent then. Find it in the list and use Replace token to set this one."
		: ""
	return Outcome.Failed({
		action: action._tag,
		message: errorMessage(error) + explanation,
		uncertain: !(error instanceof ApiError) || error.status >= 500,
		signedOut: isSignedOut(error),
	})
}

export class WriteVault extends Command.Service<WriteVault>()("dashboard/WriteVault", {
	args: { ...VaultKey, action: Action, secretField: Schema.optionalKey(Schema.String) },
	success: Outcome,
}) {
	static readonly layer = this.toLayer(({ vaultId, action, secretField }) =>
		Effect.promise(async () => {
			const input =
				secretField === undefined
					? null
					: document.querySelector<HTMLInputElement>(`input#${CSS.escape(secretField)}`)
			try {
				const outcome = await execute(vaultId, action)
				if (input?.type === "password") {
					input.value = ""
				}
				return outcome
			} catch (error) {
				return failed(action, error)
			}
		}),
	)
}
