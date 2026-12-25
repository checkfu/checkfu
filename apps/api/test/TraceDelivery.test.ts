import type { SessionTurnTrace } from "@checkfu/sdk/Traces"
import { expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import { sendTrace } from "../src/Webhooks/TraceDelivery.ts"

const traceId = "4bf92f3577b34da6a3ce929d0e0e4736"
const spanId = "00f067aa0ba902b7"
const trace: SessionTurnTrace = {
	resourceSpans: [
		{
			resource: { attributes: [{ key: "service.name", value: { stringValue: "checkfu" } }] },
			scopeSpans: [
				{
					scope: { name: "checkfu" },
					spans: [
						{
							traceId,
							spanId,
							name: "turn 1",
							kind: 2,
							startTimeUnixNano: "1000000",
							endTimeUnixNano: "2000000",
							attributes: [{ key: "checkfu.turn", value: { intValue: "1" } }],
							status: { code: 1 },
						},
					],
				},
			],
		},
	],
}

it.effect("sends a trace as protobuf or as JSON, as its exporter says", () =>
	Effect.gen(function* () {
		const seen: Array<{ readonly type: string | null; readonly body: Buffer }> = []
		const send = (protocol: Parameters<typeof sendTrace>[3]) =>
			sendTrace(
				"https://collector.example.com/v1/traces",
				JSON.stringify({ "x-api-key": "key" }),
				JSON.stringify(trace),
				protocol,
			).pipe(
				Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
					const request = new Request(input, init)
					expect(request.headers.get("x-api-key")).toBe("key")
					seen.push({
						type: request.headers.get("content-type"),
						body: Buffer.from(await request.arrayBuffer()),
					})
					return new Response(null, { status: 200 })
				}),
				Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
			)
		expect(yield* send("otlp_http_protobuf")).toBe(200)
		expect(yield* send("otlp_http_json")).toBe(200)
		const [protobuf, json] = seen
		expect(protobuf?.type).toBe("application/x-protobuf")
		// The ids travel as bytes, each after its field tag and length.
		expect(protobuf?.body.includes(Buffer.from(`0a10${traceId}1208${spanId}`, "hex"))).toBe(true)
		expect(protobuf?.body.includes("turn 1")).toBe(true)
		expect(json?.type).toBe("application/json; charset=utf-8")
		expect(JSON.parse(json?.body.toString() ?? "")).toEqual(trace)
	}),
)
