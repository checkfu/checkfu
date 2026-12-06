import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"
import { ErasureJob } from "./Erasure/ErasureJob.aggregate.ts"
import {
	ErasureJobListing,
	ErasureJobListingLive,
	ListErasureJobs,
	ListErasureJobsLive,
} from "./Erasure/ErasureJobListing.projection.ts"

export class Erasure extends Domain.Model("Erasure", {
	aggregates: [ErasureJob],
	projections: [ErasureJobListing],
	queries: [ListErasureJobs],
	sometimes: {
		ASessionErasureCompletes: (m) =>
			m.ErasureJob.some((j) => j.state.scope_kind === "session" && j.state.status === "completed"),
		AWorkspaceErasureCompletes: (m) =>
			m.ErasureJob.some(
				(j) => j.state.scope_kind === "workspace" && j.state.status === "completed",
			),
		ABlockedJobIsRetried: (m) => m.ErasureJob.some((j) => j.state.attempts >= 2),
	},
}) {}

export class ErasureDomainApi extends Domain.Api("ErasureDomainApi", {
	model: Erasure,
	commands: [
		"OpenErasureJob",
		"AdvanceErasureStage",
		"MarkErasureBlocked",
		"RetryErasureJob",
		"CompleteErasureJob",
	],
	queries: ["ListErasureJobs"],
}) {}

export const ErasureHandlersLive = Layer.mergeAll(ErasureJobListingLive, ListErasureJobsLive)
