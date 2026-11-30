import type {
	EnvironmentConfig,
	EnvironmentNetworking,
	EnvironmentSetup,
} from "@checkfu/sdk/Schemas"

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
	readonly script: string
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
] as const
export const EMPTY_SETUP: SetupDraft = { apt: "", npm: "", pip: "", script: "" }

export const setupDraft = (setup: EnvironmentSetup | undefined): SetupDraft => ({
	apt: (setup?.packages?.apt ?? []).join("\n"),
	npm: (setup?.packages?.npm ?? []).join("\n"),
	pip: (setup?.packages?.pip ?? []).join("\n"),
	script: setup?.script ?? "",
})

export const packageLines = (text: string): ReadonlyArray<string> =>
	text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "")

export const setupInput = (draft: SetupDraft): EnvironmentSetup | undefined => {
	const packages = Object.fromEntries(
		MANAGERS.flatMap(({ key }) => {
			const names = packageLines(draft[key])
			return names.length === 0 ? [] : [[key, names]]
		}),
	)
	const script = draft.script.trim() === "" ? undefined : draft.script
	const hasPackages = Object.keys(packages).length > 0
	if (!hasPackages && script === undefined) {
		return undefined
	}
	return {
		...(hasPackages ? { packages } : {}),
		...(script === undefined ? {} : { script }),
	}
}

export const sameSetup = (
	left: EnvironmentSetup | undefined,
	right: EnvironmentSetup | undefined,
) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null)

export const configInput = (
	networking: EnvironmentNetworking,
	setup: EnvironmentSetup | undefined,
): EnvironmentConfig => ({
	type: "cloud",
	networking,
	...(setup === undefined ? {} : { setup }),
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
