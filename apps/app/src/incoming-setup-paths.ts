import type { InboundBinding } from "@checkfu/sdk/Schemas"
import { inboundSourceNames } from "@checkfu/sdk/generated/InboundSourceNames"
import { hrefWith } from "./effect-ui/Navigation.ts"

export type Source = InboundBinding["type"]

export const sources = inboundSourceNames satisfies Record<Source, string>

export const isSource = (source: string): source is Source => Object.hasOwn(sources, source)

export const incomingSetupHref = (source: string, automation?: string) =>
	hrefWith("/integrations", { source: source.replace(/^catalog:/u, ""), automation })

export const newEventAutomationHref = (source: string) => hrefWith("/automations/new", { source })
