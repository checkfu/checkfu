import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"
import { AuditChain } from "./Audit/AuditChain.aggregate.ts"

export class Audit extends Domain.Model("Audit", {
	aggregates: [AuditChain],
	sometimes: {
		AnAuditRecordIsAppended: (m) => m.AuditChain.some((c) => c.state.sequence >= 1),
		AChainAdvancesPastGenesis: (m) => m.AuditChain.some((c) => c.state.sequence >= 2),
	},
}) {}

export class AuditDomainApi extends Domain.Api("AuditDomainApi", {
	model: Audit,
	commands: ["AppendAuditRecord"],
}) {}

export const AuditHandlersLive = Layer.empty
