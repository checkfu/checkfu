export interface ResourceRegistrationAttempt {
	readonly phase: "pending" | "registered" | "uncertain"
	readonly nonce: string
	readonly deadline: number
}

/** The owner may revoke while the provider is answering. Only the same live claim may commit. */
export function canActivateResourceRegistration(
	current: ResourceRegistrationAttempt | undefined,
	nonce: string,
	now: number,
): boolean {
	return (
		current !== undefined &&
		current.phase === "pending" &&
		current.nonce === nonce &&
		now < current.deadline
	)
}
