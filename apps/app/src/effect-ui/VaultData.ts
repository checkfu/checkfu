import { vaultWrites } from "../resource-writes-api.ts"
import type { JsonVaultCredential } from "@checkfu/sdk/client"
import { BEARER_SEND } from "@checkfu/sdk/CredentialTargetUrl"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { Command, Query, UiSchema } from "@effect/ui"
import { Effect, Option, Redacted, Schema } from "effect"
import { ApiError, checkfu, errorMessage, isAcceptedReceipt, isSignedOut } from "../api.ts"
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

const Send = Schema.Union([
	Schema.Struct({ type: Schema.Literal("header"), name: Schema.String, value: Schema.String }),
	Schema.Struct({
		type: Schema.Literal("basic"),
		username: Schema.String,
		password: Schema.String,
	}),
])
export const Custody = Schema.Literals(["storing", "held", "erasing", "erased"])
export const Credential = Schema.Struct({
	id: Schema.String,
	display_name: Schema.NullOr(Schema.String),
	custody: Custody,
	auth: Schema.Struct({
		scope: Schema.Struct({
			match: Schema.Literals(["exact", "prefix"]),
			targets: Schema.Array(Schema.String),
		}),
		send: Send,
	}),
	updated_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
})
export type Credential = typeof Credential.Type

const credentialView = (entry: JsonVaultCredential): Credential => ({
	id: entry.id,
	display_name: entry.display_name,
	custody: entry.custody,
	auth: { scope: entry.auth.scope, send: entry.auth.send },
	updated_at: entry.updated_at,
	archived_at: entry.archived_at,
})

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
			next_page: Schema.NullOr(Schema.String),
		}),
		items: (page) => page.data,
		key: (credential) => credential.id,
		cursor: Schema.String,
		next: (page) => Option.fromNullishOr(page.next_page),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ vaultId }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const list = await checkfu.vaults.credentials.list(
					vaultId,
					true,
					Option.getOrUndefined(cursor),
					signal,
				)
				return { data: list.data.map(credentialView), next_page: list.next_page }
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
	Prefix: { targets: Schema.Array(Schema.String), send: Send, name: Schema.NullOr(Schema.String) },
})
export type CredentialDraft = typeof CredentialDraft.Type
export const draftTarget = (draft: CredentialDraft) =>
	draft._tag === "Exact"
		? (canonicalServerUrl(draft.server) ?? draft.server)
		: draft.targets.join(" ")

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
		updated: Schema.String,
		token: Schema.Redacted(Schema.String),
	},
	ArchiveCredential: { id: Schema.String },
	DeleteCredential: { id: Schema.String },
})
type Action = typeof Action.Type

const Observation = UiSchema.TaggedEnum({
	ArchivedVault: { id: Schema.String },
	CreatedCredential: { id: Schema.String },
	RotatedCredential: { id: Schema.String, updated: Schema.String },
	ArchivedCredential: { id: Schema.String },
})

export const Receipt = Schema.Struct({ observation: Observation, signedOut: Schema.Boolean })
export type Receipt = typeof Receipt.Type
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
	DeletedVault: { erasing: Schema.Boolean },
	Waiting: { action: Operation, receipt: Receipt },
	Failed: {
		action: Operation,
		message: Schema.String,
		uncertain: Schema.Boolean,
		signedOut: Schema.Boolean,
	},
})

const observe = (id: string, action: Action): typeof Observation.Type | undefined => {
	switch (action._tag) {
		case "ArchiveVault":
			return Observation.ArchivedVault({ id })
		case "CreateCredential":
			return Observation.CreatedCredential({ id })
		case "RotateCredential":
			return Observation.RotatedCredential({ id, updated: action.updated })
		case "ArchiveCredential":
			return Observation.ArchivedCredential({ id })
		default:
			return undefined
	}
}

const complete = (action: Operation, custody: typeof Custody.Type | null = null) =>
	Outcome.Completed({ action, custody })

const credentialBody = (draft: CredentialDraft, token: string) => ({
	display_name: draft.name,
	auth:
		draft._tag === "Exact"
			? {
					type: "static_secret" as const,
					token,
					scope: { match: "exact" as const, targets: [draft.server] as const },
					send: BEARER_SEND,
				}
			: {
					type: "static_secret" as const,
					token,
					scope: { match: "prefix" as const, targets: draft.targets },
					send: draft.send,
				},
})

const execute = async (
	vaultId: string,
	action: Action,
	onAccepted: () => void,
): Promise<typeof Outcome.Type> => {
	switch (action._tag) {
		case "ArchiveVault": {
			const vault = await vaultWrites.archive(vaultId)
			return complete(action._tag, owedBy(vault) > 0 ? "erasing" : null)
		}
		case "DeleteVault":
			return Outcome.DeletedVault({
				erasing: (await vaultWrites.delete(vaultId)).secrets === "erasing",
			})
		case "CreateCredential":
			await vaultCredentialWrites.create(
				vaultId,
				credentialBody(action.draft, Redacted.value(action.token)),
				action.key,
				onAccepted,
			)
			return complete(action._tag)
		case "RotateCredential":
			await vaultCredentialWrites.update(
				vaultId,
				action.id,
				{ token: Redacted.value(action.token) },
				{ updated_at: action.updated },
				onAccepted,
			)
			return complete(action._tag)
		case "ArchiveCredential":
			return complete(
				action._tag,
				(await vaultCredentialWrites.archive(vaultId, action.id)).custody,
			)
		case "DeleteCredential":
			return complete(action._tag, (await vaultCredentialWrites.delete(vaultId, action.id)).custody)
	}
}

const failed = (action: Action, error: unknown): typeof Outcome.Type => {
	if (isAcceptedReceipt(error)) {
		const observation = observe(error.id, action)
		if (observation !== undefined) {
			return Outcome.Waiting({
				action: action._tag,
				receipt: { observation, signedOut: isSignedOut(error.cause) },
			})
		}
	}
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
				return await execute(vaultId, action, () => {
					if (input?.type === "password") {
						input.value = ""
					}
				})
			} catch (error) {
				return failed(action, error)
			}
		}),
	)
}

export const Checked = UiSchema.TaggedEnum({
	ReceiptVisible: { custody: Schema.NullOr(Custody) },
	ReceiptWaiting: { signedOut: Schema.Boolean },
})

export class CheckVaultReceipt extends Command.Service<CheckVaultReceipt>()(
	"dashboard/CheckVaultReceipt",
	{
		args: { ...VaultKey, receipt: Receipt },
		success: Checked,
	},
) {
	static readonly layer = this.toLayer(({ vaultId, receipt: { observation } }) =>
		Effect.tryPromise({
			try: async (signal) => {
				if (observation._tag === "ArchivedVault") {
					const vault = await checkfu.vaults.retrieve(observation.id, signal)
					return vault.archived_at === null
						? Checked.ReceiptWaiting({ signedOut: false })
						: Checked.ReceiptVisible({ custody: owedBy(vault) > 0 ? "erasing" : null })
				}
				const credential = await checkfu.vaults.credentials.retrieve(
					vaultId,
					observation.id,
					signal,
				)
				const visible =
					observation._tag === "CreatedCredential"
						? credential.custody !== "storing"
						: observation._tag === "RotatedCredential"
							? Date.parse(credential.updated_at) > Date.parse(observation.updated)
							: credential.archived_at !== null
				return visible
					? Checked.ReceiptVisible({ custody: credential.custody })
					: Checked.ReceiptWaiting({ signedOut: false })
			},
			catch: isSignedOut,
		}).pipe(Effect.catch((error) => Effect.succeed(Checked.ReceiptWaiting({ signedOut: error })))),
	)
}
