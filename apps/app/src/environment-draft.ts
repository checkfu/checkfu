import { blockedSetupRegistries } from "@checkfu/authoring/environment-setup"
import type { UpdateEnvironmentBody } from "@checkfu/sdk/Api"
import type { JsonEnvironment } from "@checkfu/sdk/client"
import type { EnvironmentConfig, EnvironmentNetworking } from "@checkfu/sdk/Schemas"

type SetupInput = Pick<EnvironmentConfig, "packages" | "setup">

export interface NetworkingDraft {
	readonly type: EnvironmentNetworking["type"]
	readonly hosts: ReadonlyArray<{ readonly key: number; readonly value: string }>
	readonly mcp: boolean
	readonly packageManagers: boolean
}

export interface SetupDraft {
	readonly apt: string
	readonly npm: string
	readonly pip: string
	readonly cargo: string
	readonly go: string
	readonly script: string
	readonly steps?: NonNullable<NonNullable<EnvironmentConfig["setup"]>["steps"]>
}

export interface EnvironmentDraft {
	readonly name: string
	readonly description: string
	readonly network: NetworkingDraft
	readonly setup: SetupDraft
}

export const MANAGERS = [
	{ key: "apt", label: "apt packages", example: "ripgrep" },
	{ key: "npm", label: "npm packages", example: "@scope/cli@1.2.3" },
	{ key: "pip", label: "pip packages", example: "httpie==3.2.4" },
	{ key: "cargo", label: "cargo crates", example: "ripgrep@14.1.1" },
	{ key: "go", label: "go packages", example: "golang.org/x/tools/gopls@v0.16.2" },
] as const
export const EMPTY_SETUP: SetupDraft = { apt: "", npm: "", pip: "", cargo: "", go: "", script: "" }

const setupDraft = (input: SetupInput | undefined): SetupDraft => ({
	apt: (input?.packages?.apt ?? []).join("\n"),
	npm: (input?.packages?.npm ?? []).join("\n"),
	pip: (input?.packages?.pip ?? []).join("\n"),
	cargo: (input?.packages?.cargo ?? []).join("\n"),
	go: (input?.packages?.go ?? []).join("\n"),
	script: input?.setup?.script ?? "",
	...(input?.setup?.steps === undefined ? {} : { steps: input.setup.steps }),
})

const packageLines = (text: string): ReadonlyArray<string> =>
	text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "")

export const setupInput = (draft: SetupDraft): SetupInput | undefined => {
	const packages = Object.fromEntries(
		MANAGERS.flatMap(({ key }) => {
			const names = packageLines(draft[key])
			return names.length === 0 ? [] : [[key, names]]
		}),
	)
	const script = draft.script.trim() === "" ? undefined : draft.script
	const setup =
		draft.steps !== undefined
			? { steps: draft.steps }
			: script === undefined
				? undefined
				: { script }
	const hasPackages = Object.keys(packages).length > 0
	if (!hasPackages && setup === undefined) {
		return undefined
	}
	return {
		...(hasPackages ? { packages } : {}),
		...(setup === undefined ? {} : { setup }),
	}
}

const sameSetup = (left: SetupInput | undefined, right: SetupInput | undefined) =>
	JSON.stringify(left ?? null) === JSON.stringify(right ?? null)

export const configInput = (
	networking: EnvironmentNetworking,
	setup: SetupInput | undefined,
	type: EnvironmentConfig["type"] = "cloud",
): EnvironmentConfig => ({
	type,
	networking,
	...setup,
})

export const networkDraft = (network: EnvironmentNetworking): NetworkingDraft => ({
	type: network.type,
	hosts:
		network.type === "limited" ? network.allowed_hosts.map((value, key) => ({ key, value })) : [],
	mcp: network.type === "limited" && network.allow_mcp_servers,
	packageManagers: network.type === "limited" && network.allow_package_managers,
})

export const hostValues = (hosts: NetworkingDraft["hosts"]): ReadonlyArray<string> =>
	hosts.map(({ value }) => value).filter((value) => value !== "")

export const sameHosts = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
	left.length === right.length && left.every((host, index) => host === right[index])

export const networkInput = (draft: NetworkingDraft): EnvironmentNetworking =>
	draft.type === "unrestricted"
		? { type: "unrestricted" }
		: {
				type: "limited",
				allow_mcp_servers: draft.mcp,
				allow_package_managers: draft.packageManagers,
				allowed_hosts: hostValues(draft.hosts),
			}

export const setupNetworkingProblem = ({
	network,
	setup,
}: Pick<EnvironmentDraft, "network" | "setup">) => {
	const blocked = blockedSetupRegistries(networkInput(network), setupInput(setup)?.packages)
	return blocked.length === 0
		? undefined
		: `These packages cannot install. Add ${blocked.flatMap(({ hosts }) => hosts).join(", ")} to allowed hosts, allow package managers, or remove the packages.`
}

const SETUP_FIELDS = [...MANAGERS, { key: "script", label: "Setup script" }] as const

export const sameEnvironmentDraft = (left: EnvironmentDraft, right: EnvironmentDraft): boolean =>
	left.name === right.name &&
	left.description === right.description &&
	left.network.type === right.network.type &&
	left.network.mcp === right.network.mcp &&
	left.network.packageManagers === right.network.packageManagers &&
	sameHosts(hostValues(left.network.hosts), hostValues(right.network.hosts)) &&
	SETUP_FIELDS.every(({ key }) => sameField(left.setup, right.setup, key))

export type SetupField = (typeof SETUP_FIELDS)[number]["key"]
const sameField = (left: SetupDraft, right: SetupDraft, key: SetupField) =>
	left[key] === right[key] &&
	(key !== "script" || JSON.stringify(left.steps) === JSON.stringify(right.steps))

export interface SetupConflict {
	readonly key: SetupField
	readonly label: string
	readonly savedLabel: string
	readonly saved: string
	readonly draft: string
}

export const draftOf = (environment: JsonEnvironment): EnvironmentDraft => ({
	name: environment.name,
	description: environment.description ?? "",
	network: networkDraft(environment.config.networking),
	setup: setupDraft(environment.config),
})

const reviewedField = <A>(draft: A, base: A, current: A): A => (draft === base ? current : draft)

const rebaseNetwork = (
	draft: NetworkingDraft,
	base: NetworkingDraft,
	current: NetworkingDraft,
): NetworkingDraft => {
	const hostsChanged = !sameHosts(hostValues(draft.hosts), hostValues(base.hosts))
	if (draft.type !== current.type) {
		const changed =
			draft.type !== base.type ||
			(draft.type === "limited" &&
				(hostsChanged || draft.mcp !== base.mcp || draft.packageManagers !== base.packageManagers))
		return changed ? draft : current
	}
	if (draft.type === "unrestricted") {
		return current
	}
	return {
		type: current.type,
		hosts: hostsChanged ? draft.hosts : current.hosts,
		mcp: reviewedField(draft.mcp, base.mcp, current.mcp),
		packageManagers: reviewedField(
			draft.packageManagers,
			base.packageManagers,
			current.packageManagers,
		),
	}
}

export const rebaseDraft = (
	draft: EnvironmentDraft,
	base: EnvironmentDraft,
	current: EnvironmentDraft,
	keepSavedSetup: ReadonlyArray<SetupField>,
): EnvironmentDraft => {
	const normalizedDraft = setupDraft(setupInput(draft.setup))
	const normalizedBase = setupDraft(setupInput(base.setup))
	const choice = (key: SetupField) =>
		keepSavedSetup.includes(key) || sameField(normalizedDraft, normalizedBase, key)
			? current.setup
			: draft.setup
	const commands = choice("script")
	return {
		name: reviewedField(draft.name, base.name, current.name),
		description: reviewedField(draft.description, base.description, current.description),
		network: rebaseNetwork(draft.network, base.network, current.network),
		setup: {
			apt: choice("apt").apt,
			npm: choice("npm").npm,
			pip: choice("pip").pip,
			cargo: choice("cargo").cargo,
			go: choice("go").go,
			script: commands.script,
			...(commands.steps === undefined ? {} : { steps: commands.steps }),
		},
	}
}

export const setupConflictsOf = (
	draft: SetupDraft,
	base: SetupDraft,
	saved: SetupDraft,
): Array<SetupConflict> => {
	const normalizedDraft = setupDraft(setupInput(draft))
	const normalizedBase = setupDraft(setupInput(base))
	const normalizedSaved = setupDraft(setupInput(saved))
	return SETUP_FIELDS.flatMap(({ key, label }) => {
		if (
			sameField(normalizedDraft, normalizedBase, key) ||
			sameField(normalizedSaved, normalizedBase, key) ||
			sameField(normalizedDraft, normalizedSaved, key)
		) {
			return []
		}
		const steps = key === "script" ? saved.steps : undefined
		return [
			{
				key,
				label,
				savedLabel: steps === undefined ? label : "Setup steps",
				saved:
					steps
						?.map(({ command, cwd }) => (cwd === undefined ? command : `${cwd}: ${command}`))
						.join("\n") ?? normalizedSaved[key],
				draft: normalizedDraft[key],
			},
		]
	})
}

export const changesOf = (
	base: JsonEnvironment,
	draft: EnvironmentDraft,
): UpdateEnvironmentBody => {
	const name = draft.name === base.name ? base.name : draft.name.trim()
	const description =
		draft.description === (base.description ?? "")
			? base.description
			: draft.description === ""
				? null
				: draft.description
	const previous = base.config.networking
	const policy = networkInput(draft.network)
	const setup = setupInput(draft.setup)
	const setupChanged = !sameSetup(setup, setupInput(setupDraft(base.config)))
	const policyChanged =
		policy.type !== previous.type ||
		(policy.type === "limited" &&
			previous.type === "limited" &&
			(policy.allow_mcp_servers !== previous.allow_mcp_servers ||
				policy.allow_package_managers !== previous.allow_package_managers ||
				!sameHosts(policy.allowed_hosts, previous.allowed_hosts)))
	const { packages: _edited, setup: _setup, ...untouched } = base.config
	return {
		version: base.version,
		...(name === base.name ? {} : { name }),
		...(description === base.description ? {} : { description }),
		...(policyChanged || setupChanged
			? {
					config: {
						...untouched,
						networking: policy,
						...setup,
					},
				}
			: {}),
	}
}
