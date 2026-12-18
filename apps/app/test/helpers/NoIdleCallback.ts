// The browser is never idle in a test: the dashboard fetches no screen ahead of a visit unless a test
// asks for it, so the code a test visits is not competing with the code the dashboard warms.
Object.defineProperty(globalThis, "requestIdleCallback", {
	configurable: true,
	writable: true,
	value: () => 0,
})
