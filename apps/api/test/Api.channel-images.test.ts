import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { channelIn, idIn, inWorld, message, openWorkspace } from "./helpers/ChannelWorld.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	"base64",
)
const Conversations = Schema.Struct({
	data: Schema.Tuple([Schema.Struct({ session_id: Schema.String })]),
})
const Events = Schema.Struct({
	data: Schema.Array(
		Schema.Struct({ type: Schema.String, content: Schema.optionalKey(Schema.Unknown) }),
	),
})

const secret = "signing-secret-of-images"

it(
	"gives an image to a model at an address the workspace saved for its provider",
	{ timeout: 90_000 },
	async () => {
		const saved = makeProviderCredentialTestStore(async () => Response.json({ data: [] }))
		try {
			await inWorld(
				(world) =>
					Effect.gen(function* () {
						const { workspace, make, target } = yield* openWorkspace(world, "Images")
						yield* make("/v1/provider_credentials", {
							provider: "acme",
							display_name: "Acme",
							key: "acme-fixture-key-0001",
							definition: {
								name: "Acme",
								base_url: "https://llm.acme.example/v1",
								format: "openai-completions",
								auth: { type: "bearer" },
							},
						})
						const agent_id = idIn(
							yield* make("/v1/agents", { name: "Reader", model: "acme/vision-one" }),
						)
						const channel = channelIn(
							yield* make("/v1/inbound_channels", { ...target, agent_id, signing_secret: secret }),
						)
						world.attachments.read = Effect.succeed({ status: "downloaded", bytes: PNG })
						const delivery = JSON.parse(message("1760000001.000001", "UONE", "Look at this"))
						delivery.event.files = [
							{
								id: "F1",
								name: "chart.png",
								mimetype: "image/png",
								filetype: "png",
								size: PNG.byteLength,
								mode: "hosted",
								is_external: false,
								url_private_download: "https://files.slack.com/files-pri/F1/chart.png",
							},
						]
						expect(yield* world.deliver(channel.path, secret, JSON.stringify(delivery))).toBe(200)
						yield* world.host.fire.pipe(
							Effect.repeat({
								times: 100,
								schedule: Schedule.spaced("100 millis"),
								until: () => world.replies.length > 0,
							}),
						)
						const read = <A, I>(path: string, schema: Schema.Codec<A, I>) =>
							Effect.map(world.call("GET", path, undefined, workspace), ({ body }) =>
								Schema.decodeUnknownSync(schema)(body),
							)
						const { data } = yield* read(
							`/v1/inbound_channels/${channel.id}/conversations`,
							Conversations,
						)
						const events = yield* read(`/v1/sessions/${data[0].session_id}/events`, Events)
						expect(events.data.find(({ type }) => type === "user.message")?.content).toEqual([
							{ type: "text", text: "Look at this" },
							expect.objectContaining({ type: "image" }),
						])
					}),
				saved.registry,
			)
		} finally {
			saved.close()
		}
	},
)
