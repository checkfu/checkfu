import * as Domain from "@alchemy.run/domain"
import { EnvironmentId } from "./Environment.id.ts"

export class RunnerKeyNeedsSelfHosted extends Domain.Rejection(
	"RunnerKeyNeedsSelfHosted",
	{ environment_id: EnvironmentId },
	{
		httpApiStatus: 400,
		description: "Only a self_hosted environment has a runner key.",
	},
) {}
