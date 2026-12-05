import type { EnvironmentNetworking, EnvironmentPackages } from "@checkfu/sdk/Schemas"

export const PACKAGE_REGISTRY_HOSTS: ReadonlyArray<string> = [
	"registry.npmjs.org",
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

export const SETUP_REGISTRY_HOSTS: Readonly<Record<"apt" | "npm" | "pip", ReadonlyArray<string>>> =
	{
		apt: PACKAGE_REGISTRY_HOSTS.filter((host) => host === "deb.debian.org"),
		npm: PACKAGE_REGISTRY_HOSTS.filter((host) => host === "registry.npmjs.org"),
		pip: PACKAGE_REGISTRY_HOSTS.filter(
			(host) => host === "pypi.org" || host === "files.pythonhosted.org",
		),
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
	return (["apt", "npm", "pip"] as const).flatMap((manager) => {
		if ((packages?.[manager] ?? []).length === 0) {
			return []
		}
		const hosts = SETUP_REGISTRY_HOSTS[manager].filter(
			(host) => !isAllowedHost(network.allowed_hosts, host),
		)
		return hosts.length === 0 ? [] : [{ manager, hosts }]
	})
}
