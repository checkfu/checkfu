import type { InboundBinding } from "@checkfu/sdk/Schemas"
import { hrefWith } from "./effect-ui/Navigation.ts"

export type Source = InboundBinding["type"]

export const sources = {
	webhook: "Signed webhook",
	discord: "Discord",
	github: "GitHub",
	linear: "Linear",
	notion: "Notion",
	clerk: "Clerk",
	paddle: "Paddle",
	polar: "Polar",
	resend: "Resend",
	stripe: "Stripe",
} satisfies Record<Source, string>

export const isSource = (source: string): source is Source => Object.hasOwn(sources, source)

export const incomingSetupHref = (source: string, automation?: string) =>
	hrefWith("/integrations", { source, automation })

export const newEventAutomationHref = (source: string) => hrefWith("/automations/new", { source })
