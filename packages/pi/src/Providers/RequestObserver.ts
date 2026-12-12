import type { StreamOptions } from "@earendil-works/pi-ai"

const requestObserver = Symbol("providerRequestObserver")

export type ProviderRequestObserver = (send: () => Promise<Response>) => Promise<Response>

interface ObservedOptions extends StreamOptions {
	readonly [requestObserver]?: ProviderRequestObserver
}

// Stream option spreads retain this private callback without adding it to provider payloads.
export const observeProviderRequests = <Options extends StreamOptions | undefined>(
	options: Options,
	observe: ProviderRequestObserver,
): Options & ObservedOptions => ({ ...options, [requestObserver]: observe })

export const observedProviderFetch = (
	options: StreamOptions | undefined,
	send: typeof fetch,
): typeof fetch => {
	const observed: ObservedOptions | undefined = options
	const observe = observed?.[requestObserver]
	return observe === undefined ? send : (input, init) => observe(() => send(input, init))
}
