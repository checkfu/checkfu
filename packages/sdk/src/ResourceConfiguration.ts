import type { ResourceMetadata } from "./Schemas.ts"

export const memoryStoreProjectDefinition = ({
	name,
	description,
	metadata,
}: {
	readonly name: string
	readonly description?: string
	readonly metadata?: ResourceMetadata
}) => ({
	kind: "memory_store" as const,
	body: {
		name,
		description: description ?? "",
		...(metadata === undefined || Object.keys(metadata).length === 0 ? {} : { metadata }),
	},
})

export const vaultProjectDefinition = ({
	display_name,
	metadata,
}: {
	readonly display_name: string
	readonly metadata?: ResourceMetadata
}) => ({
	kind: "vault" as const,
	body: {
		display_name,
		...(metadata === undefined || Object.keys(metadata).length === 0 ? {} : { metadata }),
	},
})
