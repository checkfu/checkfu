import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import { harnessContainerImage } from "@checkfu/cloudflare-harnesses/container-image"

export const nativeImageProps = Effect.gen(function* () {
	const schedulingPolicy = "durable_object" as const
	const managed = yield* Config.Boolean("CHECKFU_MANAGED_DEPLOYMENT").pipe(
		Config.withDefault(false),
	)
	if (managed) {
		const image = yield* Config.NonEmptyString("CHECKFU_NATIVE_HARNESS_IMAGE")
		return { schedulingPolicy, image }
	}
	const { context, dockerfile } = harnessContainerImage()
	return { schedulingPolicy, context, dockerfile }
})

export class NativeHarnessMachine extends Cloudflare.Container<NativeHarnessMachine>()(
	"NativeHarnessMachine",
	nativeImageProps,
) {}
