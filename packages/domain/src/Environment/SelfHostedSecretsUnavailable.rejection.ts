import * as Domain from "@alchemy.run/domain"
import { EnvironmentId } from "./Environment.id.ts"

export class SelfHostedSecretsUnavailable extends Domain.Rejection(
	"SelfHostedSecretsUnavailable",
	{ environment_id: EnvironmentId },
	{
		httpApiStatus: 400,
		description:
			"Machine credentials and repositories with an authorization_token are not available on self_hosted environments yet.",
	},
) {}
