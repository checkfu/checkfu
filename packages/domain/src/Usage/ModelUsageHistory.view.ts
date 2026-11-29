import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { SessionUsage, UsageRequestCounted } from "./SessionUsage.aggregate.ts"

export class ModelUsageHistory extends Domain.View("ModelUsageHistory", {
	version: 1,
	from: [SessionUsage],
	key: SessionUsage,
	state: Schema.Null,
	initial: null,
	events: [UsageRequestCounted],
	evolve: { "session_usage.request_counted": () => null },
}) {}
