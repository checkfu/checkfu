import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"
import { SiteVisibility } from "./SiteAccess/SiteVisibility.aggregate.ts"

export class SiteAccess extends Domain.Model("SiteAccess", {
	aggregates: [SiteVisibility],
	sometimes: {
		ASiteIsMadePrivate: (m) =>
			m.SiteVisibility.some((s) => s.state.initialized && s.state.visibility === "private"),
		ASiteIsMadePublic: (m) =>
			m.SiteVisibility.some((s) => s.state.initialized && s.state.visibility === "public"),
	},
}) {}

export class SiteAccessDomainApi extends Domain.Api("SiteAccessDomainApi", {
	model: SiteAccess,
	commands: ["SetSiteVisibility"],
}) {}

export const SiteAccessHandlersLive = Layer.empty
