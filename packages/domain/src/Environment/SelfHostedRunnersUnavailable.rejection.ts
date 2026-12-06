import * as Domain from "@alchemy.run/domain"
import { EnvironmentId } from "./Environment.id.ts"

export class SelfHostedRunnersUnavailable extends Domain.Rejection(
	"SelfHostedRunnersUnavailable",
	{ environment_id: EnvironmentId },
	{
		httpApiStatus: 400,
		description:
			"Self-hosted runners are not available yet; start sessions on a cloud environment.",
	},
) {}
