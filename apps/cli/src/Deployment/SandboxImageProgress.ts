import * as Schema from "effect/Schema"

export const SANDBOX_IMAGE_PROGRESS_PREFIX = "@checkfu-image-progress "

const Image = Schema.Literals(["workspace", "native"])
const Positive = Schema.Int.check(Schema.isGreaterThan(0))
const Bytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Transfer = Schema.Struct({
	action: Schema.Literals(["downloading", "uploading"]),
	index: Positive,
	total: Positive,
	bytes: Bytes,
})

export const SandboxImageProgress = Schema.Union([
	Schema.Struct({ image: Image, action: Schema.Literals(["checking", "available"]) }),
	Schema.Struct({ image: Image, ...Transfer.fields }),
])

export type SandboxImage = typeof Image.Type
export type ImageCopyProgress = { readonly action: "checking" | "available" } | typeof Transfer.Type

export const decodeSandboxImageProgress = Schema.decodeUnknownOption(
	Schema.fromJsonString(SandboxImageProgress),
)

export const formatSandboxImageProgress = (progress: typeof SandboxImageProgress.Type): string => {
	const description = `the ${progress.image} sandbox image`
	if ("index" in progress) {
		const { action, index, total, bytes } = progress
		const size =
			bytes < 1024 * 1024
				? `${Math.ceil(bytes / 1024)} KiB`
				: `${Number((bytes / (1024 * 1024)).toFixed(1))} MiB`
		const verb = action === "downloading" ? "Downloading" : "Uploading"
		return `${verb} ${description} (part ${index} of ${total}, ${size}).`
	}
	return progress.action === "checking"
		? `Checking ${description}.`
		: `The ${progress.image} sandbox image is already available.`
}
