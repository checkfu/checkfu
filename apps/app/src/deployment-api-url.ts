import { dashboardFetch } from "./dashboard-fetch.ts"

export const deploymentApiUrl = async (): Promise<string> => {
	const response = await dashboardFetch("/auth/deployment")
	if (!response.ok) {
		throw new Error("Could not get this deployment’s API URL for the export.")
	}
	const body: unknown = await response.json()
	if (
		typeof body !== "object" ||
		body === null ||
		!("api_url" in body) ||
		typeof body.api_url !== "string"
	) {
		throw new Error("This deployment did not return its API URL.")
	}
	return body.api_url
}
