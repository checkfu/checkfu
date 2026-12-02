export interface ProviderTransport {
	readonly endpoint: URL
	readonly model: string
	readonly headers: HeadersInit
	readonly fetch?: typeof fetch
}
