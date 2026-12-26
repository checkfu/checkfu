import type {
	EnvironmentConfig,
	EnvironmentNetworking,
	EnvironmentPackages,
} from "@checkfu/sdk/Schemas"

const npmRegistryHost = "registry.npmjs.org"

export const PACKAGE_REGISTRY_HOSTS: ReadonlyArray<string> = [
	npmRegistryHost,
	"registry.yarnpkg.com",
	"pypi.org",
	"files.pythonhosted.org",
	"crates.io",
	"index.crates.io",
	"static.crates.io",
	"proxy.golang.org",
	"sum.golang.org",
	"rubygems.org",
	"index.rubygems.org",
	"repo.maven.apache.org",
	"repo1.maven.org",
	"deb.debian.org",
]

export const SETUP_PACKAGE_MANAGERS = ["apt", "npm", "pip", "cargo", "go"] as const
export type SetupPackageManager = (typeof SETUP_PACKAGE_MANAGERS)[number]

const debianHost = "deb.debian.org"

export const SETUP_REGISTRY_HOSTS: Readonly<Record<SetupPackageManager, ReadonlyArray<string>>> = {
	apt: [debianHost],
	npm: [npmRegistryHost],
	pip: PACKAGE_REGISTRY_HOSTS.filter(
		(host) => host === "pypi.org" || host === "files.pythonhosted.org",
	),
	cargo: [...PACKAGE_REGISTRY_HOSTS.filter((host) => host.endsWith("crates.io")), debianHost],
	go: [...PACKAGE_REGISTRY_HOSTS.filter((host) => host.endsWith("golang.org")), debianHost],
}

export const isAllowedHost = (allowed: ReadonlyArray<string> | null, host: string): boolean =>
	allowed === null || allowed.some((entry) => entry.toLowerCase() === host.toLowerCase())

export const blockedSetupRegistries = (
	network: EnvironmentNetworking,
	packages: EnvironmentPackages | undefined,
) => {
	if (network.type !== "limited" || network.allow_package_managers) {
		return []
	}
	return SETUP_PACKAGE_MANAGERS.flatMap((manager) => {
		if ((packages?.[manager] ?? []).length === 0) {
			return []
		}
		const hosts = SETUP_REGISTRY_HOSTS[manager].filter(
			(host) => !isAllowedHost(network.allowed_hosts, host),
		)
		return hosts.length === 0 ? [] : [{ manager, hosts }]
	})
}

/** Why a machine of this config could not install its packages. */
export const setupNetworkingProblem = (config: EnvironmentConfig): string | undefined => {
	const blocked = blockedSetupRegistries(config.networking, config.packages)
	return blocked.length === 0
		? undefined
		: `The environment's setup installs ${blocked.map(({ manager }) => manager).join(", ")} packages, but its networking cannot reach ${blocked.flatMap(({ hosts }) => hosts).join(", ")}. Set networking.allow_package_managers to true, add those hosts to networking.allowed_hosts, or remove the packages.`
}
