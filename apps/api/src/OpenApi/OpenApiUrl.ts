import { isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u

export const publicDocumentHost = (url: string): boolean => {
	if (!URL.canParse(url)) {
		return false
	}
	const host = new URL(url).hostname.toLowerCase().replace(/\.+$/u, "")
	return (
		!isLocalOrPrivateHost(host) &&
		!host.startsWith("[") &&
		!IPV4.test(host) &&
		host !== "metadata.azure.com"
	)
}

export const openApiBasePath = (url: URL): string => url.pathname.replace(/\/+$/u, "")
