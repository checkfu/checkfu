import { matchesBinding, matchesRepositoryBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { MAX_MACHINE_CREDENTIALS } from "@checkfu/sdk/Limits"
import type { MachineCredential } from "@checkfu/sdk/Schemas"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

export const CREDENTIAL_HEADER = "x-checkfu-credential"

export const MachineCredentialBinding = Schema.Struct({
	credential_id: Schema.String,
	vault_id: Schema.String,
	env: Schema.NullOr(Schema.String),
	match: Schema.Literal("prefix"),
	targets: Schema.Array(Schema.String),
})
export type MachineCredentialBinding = typeof MachineCredentialBinding.Type

export interface MachineCredentialPlace {
	readonly vault_id: string | null
	readonly match: "exact" | "prefix"
	readonly targets: ReadonlyArray<string> | null
}

export interface RequestedMachineCredential {
	readonly credential_id: string
	readonly env?: string | undefined
	readonly implied?: boolean
}

const hostOf = (target: string): string => new URL(target).host.toLowerCase()

export const resolveMachineCredentials = (input: {
	readonly requested: ReadonlyArray<RequestedMachineCredential>
	readonly vaultIds: ReadonlyArray<string>
	readonly places: ReadonlyArray<MachineCredentialPlace>
	readonly allowedHosts: ReadonlyArray<string> | null
}): Result.Result<ReadonlyArray<MachineCredential>, string> => {
	const resolved: Array<MachineCredential> = []
	const envs = new Set<string>()
	const seen = new Set<string>()
	const vaults = new Set(input.vaultIds)
	const allowed =
		input.allowedHosts === null
			? null
			: new Set(input.allowedHosts.map((host) => host.toLowerCase()))
	for (const [index, asked] of input.requested.entries()) {
		const place = input.places[index]
		const id = asked.credential_id
		if (asked.implied === true) {
			const usable =
				!seen.has(id) &&
				place !== undefined &&
				place.vault_id !== null &&
				place.targets !== null &&
				place.match === "prefix" &&
				vaults.has(place.vault_id) &&
				(allowed === null || place.targets.some((target) => allowed.has(hostOf(target)))) &&
				(asked.env === undefined || !envs.has(asked.env))
			if (usable) {
				seen.add(id)
				if (asked.env !== undefined) {
					envs.add(asked.env)
				}
				resolved.push({ credential_id: id, vault_id: place.vault_id, env: asked.env ?? null })
			}
			continue
		}
		if (seen.has(id)) {
			return Result.fail(`machine_credentials names credential ${id} more than once.`)
		}
		seen.add(id)
		if (place === undefined || place.vault_id === null || place.targets === null) {
			return Result.fail(`Credential ${id} is not an active credential in an active vault.`)
		}
		if (place.match !== "prefix") {
			return Result.fail(
				`Credential ${id} has an exact scope, which sends it to one address only, such as an MCP server. A machine credential needs a prefix scope covering the addresses the session's command line tools call.`,
			)
		}
		if (!vaults.has(place.vault_id)) {
			return Result.fail(
				`Credential ${id} is in vault ${place.vault_id}, which is not in the session's vault_ids. Add the vault to vault_ids.`,
			)
		}
		if (allowed !== null && !place.targets.some((target) => allowed.has(hostOf(target)))) {
			return Result.fail(
				`The environment's networking does not let the session's machine reach any target of credential ${id} (${[...new Set(place.targets.map(hostOf))].join(", ")}). Add a host to its allowed_hosts.`,
			)
		}
		const env = asked.env ?? null
		if (env !== null) {
			if (envs.has(env)) {
				return Result.fail(`machine_credentials sets the variable ${env} more than once.`)
			}
			envs.add(env)
		}
		resolved.push({ credential_id: id, vault_id: place.vault_id, env })
	}
	return resolved.length > MAX_MACHINE_CREDENTIALS
		? Result.fail(
				`The session's machine can use at most ${MAX_MACHINE_CREDENTIALS} credentials, counting the environment_variable credentials in its vaults; it was given ${resolved.length}.`,
			)
		: Result.succeed(resolved)
}

export const machinePlaceholders = (): ((credentialId: string) => string) => {
	const made = new Map<string, string>()
	return (credentialId) => {
		const known = made.get(credentialId)
		if (known !== undefined) {
			return known
		}
		const placeholder = `checkfu-credential-${crypto.randomUUID().replaceAll("-", "")}`
		made.set(credentialId, placeholder)
		return placeholder
	}
}

export const machineEnvironment = (
	bindings: ReadonlyArray<MachineCredentialBinding>,
	placeholderOf: (credentialId: string) => string,
): Readonly<Record<string, string>> =>
	Object.fromEntries(
		bindings.flatMap((binding) =>
			binding.env === null ? [] : [[binding.env, placeholderOf(binding.credential_id)] as const],
		),
	)

export const withMachineCredentials =
	(options: {
		readonly bindings: () => ReadonlyArray<MachineCredentialBinding>
		readonly reserved?: (request: Request) => boolean
		readonly viaVault: (binding: MachineCredentialBinding, request: Request) => Promise<Response>
		readonly fetch: (request: Request) => Promise<Response>
	}) =>
	async (request: Request): Promise<Response> => {
		const bindings = options.reserved?.(request) === true ? [] : options.bindings()
		const direct = bindings.filter((binding) => matchesBinding(binding, request.url))
		const respelled =
			direct.length > 0
				? []
				: bindings.filter((binding) => matchesRepositoryBinding(binding, request.url))
		const matching = respelled.length === 1 ? respelled : direct
		const [only, ...others] = matching
		const headers = new Headers(request.headers)
		headers.delete(CREDENTIAL_HEADER)
		if (only === undefined) {
			return options.fetch(new Request(request, { headers }))
		}
		if (others.length > 0) {
			return new Response(
				`More than one credential bound to the session's machine matches ${new URL(request.url).origin}: ${matching.map((binding) => binding.credential_id).join(", ")}. Bind only one credential for each address.`,
				{ status: 403 },
			)
		}
		headers.set(CREDENTIAL_HEADER, only.credential_id)
		return options.viaVault(only, new Request(request, { headers }))
	}

export const describeMachineCredentials = (
	bindings: ReadonlyArray<MachineCredentialBinding>,
): string | null =>
	bindings.length === 0
		? null
		: [
				"Credentials your machine's command line tools use. A request from the machine to one of these addresses is sent with that credential, added outside the machine, so the tool authenticates without you seeing or typing the token:",
				...bindings.map(
					(binding) =>
						`- ${binding.targets.join(", ")} (and everything under it)${binding.env === null ? "" : `. $${binding.env} holds a placeholder: pass it wherever a tool asks for a token`}`,
				),
			].join("\n")
