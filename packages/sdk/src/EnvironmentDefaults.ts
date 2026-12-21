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
	...(config?.services === undefined ? {} : { services: config.services }),
	...(config?.browser === undefined ? {} : { browser: config.browser }),
	...(config?.machine === undefined ? {} : { machine: config.machine }),
})

export const environmentMetadata = (metadata: ResourceMetadata | undefined): ResourceMetadata =>
	Object.fromEntries(Object.entries(metadata ?? {}).filter(([, value]) => value !== ""))
