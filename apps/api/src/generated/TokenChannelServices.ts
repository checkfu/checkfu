// Generated from the installed Integrations catalog: the definitions of catalog channels proven by a vendor-signed token, loaded on first use.
import type { ServiceDefinition } from "@checkfu/integrations/validate"

export const tokenChannelServices = {
	"google-chat": async () => (await import("@checkfu/integrations/services/google-chat")).default,
	"microsoft-teams": async () =>
		(await import("@checkfu/integrations/services/microsoft-teams")).default,
} satisfies Readonly<Record<string, () => Promise<ServiceDefinition>>>
