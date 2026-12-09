import type { AutomationGraph } from "@checkfu/sdk/Schemas"

export const openApiPreviewGraph = (url: string, vaultId: string, credentialId: string) =>
	({
		start: "update",
		connections: { tracker: url },
		nodes: {
			update: {
				type: "tool",
				target: {
					type: "openapi",
					url: "connection:tracker",
					operation: {
						name: "update_issue",
						description: "Update an issue.",
						method: "post",
						path: "/issues/{id}",
						parameters: [
							{ name: "id", in: "path", required: true, style: "simple", explode: false },
						],
						input_schema: {},
					},
				},
				vault_id: vaultId,
				credential_id: credentialId,
				arguments: { path: { id: "{{trigger.body.id}}" } },
				then: { out: null, error: null },
			},
		},
	}) satisfies AutomationGraph
