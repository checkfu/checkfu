import { materializeEnvironmentServices } from "./Schemas.ts"
import type { EnvironmentConfig, EnvironmentConfigInput, ResourceMetadata } from "./Schemas.ts"

export const DEFAULT_ENVIRONMENT_CONFIG: EnvironmentConfig = {
	type: "cloud",
	networking: { type: "unrestricted" },
}

export const materializeEnvironmentConfig = (
	config?: EnvironmentConfigInput,
): EnvironmentConfig => ({
	type: config?.type ?? "cloud",
	networking: config?.networking ?? DEFAULT_ENVIRONMENT_CONFIG.networking,
	...(config?.packages === undefined ? {} : { packages: config.packages }),
	...(config?.env === undefined ? {} : { env: config.env }),
	...(config?.files === undefined ? {} : { files: config.files }),
	...(config?.setup === undefined ? {} : { setup: config.setup }),
	...(config?.services === undefined
		? {}
		: { services: materializeEnvironmentServices(config.services) }),
	...(config?.browser === undefined ? {} : { browser: config.browser }),
	...(config?.machine === undefined ? {} : { machine: config.machine }),
})

/** The config an update saves: with `networking` it replaces the saved one, without it the fields left out stay. */
export const updatedEnvironmentConfig = (
	saved: EnvironmentConfig,
	{ networking, ...sent }: Partial<EnvironmentConfigInput>,
): EnvironmentConfig => {
	const type = sent.type ?? saved.type
	if (networking !== undefined) {
		return materializeEnvironmentConfig({ ...sent, type, networking })
	}
	const { services, ...fields } = sent
	return {
		...saved,
		...fields,
		type,
		...(services === undefined ? {} : { services: materializeEnvironmentServices(services) }),
	}
}

export const environmentMetadata = (metadata: ResourceMetadata | undefined): ResourceMetadata =>
	Object.fromEntries(Object.entries(metadata ?? {}).filter(([, value]) => value !== ""))
