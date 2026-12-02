import { buildMachineImages } from "../../../api/test/workerd/MachineImages.ts"

// Each browser journey starts its own Alchemy stack; parallel journeys would otherwise run the cold
// image builds inside their timeouts.
export default async () => {
	if (process.env["CHECKFU_REQUIRE_BROWSER"] === "1") {
		await buildMachineImages()
	}
}
