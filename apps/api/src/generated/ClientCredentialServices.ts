// Generated from the installed Integrations catalog: the catalog APIs that accept a client-credentials credential sent as a Bearer access token, with those credentials' IDs and the definition loaded on first use.
import type { ServiceDefinition } from "@checkfu/integrations/validate"

export const clientCredentialServices = {
	airbyte: {
		credentials: ["cloud_application"],
		load: async () => (await import("@checkfu/integrations/services/airbyte")).default,
	},
	crowdstrike: {
		credentials: ["client"],
		load: async () => (await import("@checkfu/integrations/services/crowdstrike")).default,
	},
	"culture-amp": {
		credentials: ["client"],
		load: async () => (await import("@checkfu/integrations/services/culture-amp")).default,
	},
	hotjar: {
		credentials: ["client"],
		load: async () => (await import("@checkfu/integrations/services/hotjar")).default,
	},
	jamf: {
		credentials: ["client"],
		load: async () => (await import("@checkfu/integrations/services/jamf")).default,
	},
	"microsoft-teams": {
		credentials: ["bot"],
		load: async () => (await import("@checkfu/integrations/services/microsoft-teams")).default,
	},
	spotify: {
		credentials: ["app"],
		load: async () => (await import("@checkfu/integrations/services/spotify")).default,
	},
} satisfies Readonly<
	Record<
		string,
		{ readonly credentials: ReadonlyArray<string>; readonly load: () => Promise<ServiceDefinition> }
	>
>
