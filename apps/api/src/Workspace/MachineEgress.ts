import { isAllowedHost, PACKAGE_REGISTRY_HOSTS } from "@checkfu/authoring/environment-setup"
import type { EnvironmentConfig } from "@checkfu/sdk/Schemas"
import { isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"

export const WORKSPACE_STORAGE_ORIGIN = "http://checkfu-storage.internal"

export const notAllowed = (host: string) =>
	`The session's environment does not let the workspace reach ${host}: add it to its networking's allowed_hosts.`

export {
	isAllowedHost,
	PACKAGE_REGISTRY_HOSTS,
	SETUP_REGISTRY_HOSTS,
} from "@checkfu/authoring/environment-setup"

export const createWorkspaceFetch =
	(options: {
		readonly egress: (request: Request) => Promise<Response>
		readonly storageProxy?: (request: Request) => Promise<Response>
	}) =>
	async (request: Request): Promise<Response> => {
		const url = new URL(request.url)
		if (url.origin === WORKSPACE_STORAGE_ORIGIN) {
			if (options.storageProxy === undefined) {
				return new Response("The workspace storage proxy is unavailable for this session.", {
					status: 503,
				})
			}
			return options.storageProxy(request)
		}
		return options.egress(request)
	}

export const allowedHostsOf = (config: EnvironmentConfig | null): ReadonlyArray<string> | null =>
	config === null
		? []
		: config.networking.type === "limited"
			? [
					...config.networking.allowed_hosts,
					...(config.networking.allow_package_managers ? PACKAGE_REGISTRY_HOSTS : []),
				]
			: null

export const pinnedAllowedHosts = (
	pinned: { readonly config: EnvironmentConfig | null } | undefined,
): ReadonlyArray<string> | null => (pinned === undefined ? [] : allowedHostsOf(pinned.config))

export interface MachineNetwork {
	readonly allowedHosts: () => ReadonlyArray<string> | null
	readonly fetch: (request: Request) => Promise<Response>
}

export const createMachineEgress =
	(network: MachineNetwork) =>
	async (request: Request): Promise<Response> => {
		const { host, hostname } = new URL(request.url)
		const allowed = network.allowedHosts()
		if (!isAllowedHost(allowed, host)) {
			return new Response(notAllowed(host), { status: 403 })
		}
		if (allowed === null && isLocalOrPrivateHost(hostname)) {
			return new Response(
				`The workspace cannot reach ${host}: it is a local or private address. To permit it, set the environment's networking to limited and list in allowed_hosts every host it needs.`,
				{ status: 403 },
			)
		}
		return network.fetch(new Request(request, { redirect: "manual" }))
	}
