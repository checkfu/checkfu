import { browserNetworkingProblem } from "@checkfu/pi/session-protocol"
import type { EnvironmentConfig } from "@checkfu/sdk/Schemas"

export { EnvironmentId } from "./Environment/Environment.id.ts"
export {
	EnvironmentNetworking,
	MAX_ENVIRONMENT_DESCRIPTION_LENGTH,
	MAX_ENVIRONMENT_NAME_LENGTH,
} from "./Environment/EnvironmentTypes.ts"

export const environmentRuntimeProblem = (config: EnvironmentConfig): string | undefined => {
	if (
		config.browser?.type === "cdp" &&
		(config.type !== "self_hosted" || config.networking.type !== "unrestricted")
	) {
		return "A CDP browser requires a self_hosted environment with unrestricted networking. The remote browser controls its own network."
	}
	if (config.type === "self_hosted" && config.machine !== undefined) {
		return "A self_hosted environment's runner chooses its machines: machine applies only to a cloud environment."
	}
	return browserNetworkingProblem(config.browser, config.networking)
}
