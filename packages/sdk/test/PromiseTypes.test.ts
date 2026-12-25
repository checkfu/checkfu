import { describe, expectTypeOf, it } from "@effect/vitest"
import type * as Api from "../src/Api.ts"
import type * as Client from "../src/Checkfu.ts"
import type * as Root from "../src/index.ts"
import type * as Schemas from "../src/Schemas.ts"
import type { PromiseOperationTypes } from "../src/generated/FetchBindings.ts"
import type { SDK_OPERATION_BINDINGS } from "../src/generated/OperationBindings.ts"
import type { Secret } from "../src/SecretValue.ts"
import type { UploadFileParams } from "../src/UploadBody.ts"
import type {
	EndpointJsonSuccess,
	EndpointQuery,
	IsoDateTimes,
	PromiseBody,
	PromiseQuery,
} from "../src/Runtime.ts"

type Binding = (typeof SDK_OPERATION_BINDINGS)[number]
type Operation = keyof PromiseOperationTypes
type Group<O> = Extract<Binding, { readonly operationId: O }>["apiGroup"]
type Endpoint<O> = Extract<Binding, { readonly operationId: O }>["apiEndpoint"]

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

// The Effect client reads an event of a later type as `unknown_event`; the Promise client's page holds it as sent.
type KnownEvents<Page extends { readonly data: ReadonlyArray<unknown> }> = Omit<Page, "data"> & {
	readonly data: ReadonlyArray<Exclude<Page["data"][number], { readonly type: "unknown_event" }>>
}

// Operations whose generated plain type differs from the schema-derived one.
type Drift<Side extends "result" | "body" | "query"> = {
	// An event stream has no JSON result; its events are compared below.
	[O in Operation]: Side extends "result"
		? Extract<Binding, { readonly operationId: O }>["kind"] extends "sse"
			? never
			: Compare<O, Side>
		: Compare<O, Side>
}[Operation]

// Bodies with a repository token: the Promise client also takes `secret()` there, the Effect client a string only.
type RepositoryTokenOperation =
	| "codingTasks.delegateTask"
	| "sessions.create"
	| "sessions.resources.update"

type TokenAsText<T> = T extends unknown
	? {
			[K in keyof T]: K extends "authorization_token" | "credential"
				? Exclude<T[K], Secret>
				: K extends "resources"
					? ResourcesAsText<T[K]>
					: T[K]
		}
	: never

type ResourcesAsText<T> =
	T extends ReadonlyArray<infer Resource> ? ReadonlyArray<TokenAsText<Resource>> : T

type PlainSide<O extends Operation, Side extends "result" | "body" | "query"> = [Side, O] extends [
	"body",
	RepositoryTokenOperation,
]
	? TokenAsText<PromiseOperationTypes[O][Side]>
	: PromiseOperationTypes[O][Side]

type Compare<O extends Operation, Side extends "result" | "body" | "query"> =
	Group<O> extends infer G extends keyof typeof Api.CheckfuApi.groups
		? Same<
				PlainSide<O, Side>,
				Side extends "result"
					? O extends "sessions.events.list"
						? KnownEvents<EndpointJsonSuccess<"sessions", "listEvents">>
						: EndpointJsonSuccess<
								G,
								Endpoint<O> & keyof (typeof Api.CheckfuApi.groups)[G]["endpoints"]
							>
					: Side extends "body"
						? PromiseBody<G, Endpoint<O> & keyof (typeof Api.CheckfuApi.groups)[G]["endpoints"]>
						: PromiseQuery<G, Endpoint<O> & keyof (typeof Api.CheckfuApi.groups)[G]["endpoints"]>
			> extends true
			? never
			: O
		: O

describe("plain Promise types", () => {
	it("match the schema-derived result, body and query of every operation", () => {
		expectTypeOf<Drift<"result">>().toEqualTypeOf<never>()
		expectTypeOf<Drift<"body">>().toEqualTypeOf<never>()
		expectTypeOf<Drift<"query">>().toEqualTypeOf<never>()
	})

	it("let one local tool definition also declare the tool on an agent", () => {
		type CustomTool = Extract<
			NonNullable<Root.AgentCreateParams["tools"]>[number],
			{ readonly type: "custom" }
		>
		expectTypeOf<Root.ErasedLocalToolDefinition["inputSchema"]>().toExtend<
			CustomTool["input_schema"]
		>()
		expectTypeOf<
			ReturnType<typeof Root.defineTool>
		>().toEqualTypeOf<Root.ErasedLocalToolDefinition>()
		expectTypeOf<{ readonly type: string; readonly title: string | undefined }>().toExtend<
			Root.LocalToolDefinition["inputSchema"]
		>()
		expectTypeOf<{ readonly type: string; readonly title: string | undefined }>().toExtend<
			Parameters<typeof Root.runWithLocalTools>[1]["tools"][number]["inputSchema"]
		>()
	})

	it("name the stop reasons of a local tool run and accept one from a newer server", () => {
		type StopReason = Root.RunWithLocalToolsResult["stopReason"]
		type Named<T extends string> = T extends string
			? Record<never, never> extends Record<T, true>
				? never
				: T
			: never
		expectTypeOf<Named<StopReason>>().toEqualTypeOf<
			| Extract<
					Client.JsonSessionEvent,
					{ readonly type: "session.status_idle" }
			  >["stop_reason"]["type"]
			| "terminated"
			| "archived"
		>()
		expectTypeOf<string>().toExtend<StopReason>()
	})

	it("match the schema-derived event and resource types", () => {
		expectTypeOf<
			Same<Client.JsonSessionEvent, IsoDateTimes<Api.SessionEvent>>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonSessionStreamEvent, IsoDateTimes<Api.SessionStreamEvent>>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<
				Client.JsonListSessionEventsResponse,
				KnownEvents<IsoDateTimes<Api.ListSessionEventsResponse>>
			>
		>().toEqualTypeOf<true>()
		expectTypeOf<Same<Client.JsonAgent, IsoDateTimes<Api.Agent>>>().toEqualTypeOf<true>()
		expectTypeOf<Same<Client.JsonSession, IsoDateTimes<Api.Session>>>().toEqualTypeOf<true>()
		expectTypeOf<Same<Client.JsonAutomation, IsoDateTimes<Api.Automation>>>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonEnvironment, IsoDateTimes<Api.Environment>>
		>().toEqualTypeOf<true>()
		expectTypeOf<Same<Client.JsonArtifact, IsoDateTimes<Api.Artifact>>>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonArtifactSummary, IsoDateTimes<Api.ArtifactSummary>>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonArtifactVersion, IsoDateTimes<Api.ArtifactVersion>>
		>().toEqualTypeOf<true>()
		expectTypeOf<Same<Client.JsonVault, IsoDateTimes<Api.Vault>>>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonVaultCredential, IsoDateTimes<Api.VaultCredential>>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<
				PromiseOperationTypes["files.retrieve"]["result"],
				EndpointJsonSuccess<"files", "upload">
			>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonAutomationRun, IsoDateTimes<Api.AutomationRun>>
		>().toEqualTypeOf<true>()
		expectTypeOf<Same<Client.JsonWebhook, IsoDateTimes<Api.Webhook>>>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonWebhookCreated, IsoDateTimes<Api.WebhookCreated>>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonWebhookDeleted, IsoDateTimes<Api.WebhookDeleted>>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonWebhookDelivery, IsoDateTimes<Api.WebhookDelivery>>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonWebhookSecretRotated, IsoDateTimes<Api.WebhookSecretRotated>>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<
				{ [K in Exclude<keyof UploadFileParams, "body">]-?: NonNullable<UploadFileParams[K]> },
				{
					[K in keyof EndpointQuery<"files", "upload">]-?: NonNullable<
						EndpointQuery<"files", "upload">[K]
					>
				}
			>
		>().toEqualTypeOf<true>()
		expectTypeOf<Same<Root.WebhookEventType, Schemas.WebhookEventType>>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonSessionUsage, IsoDateTimes<Api.SessionUsage>>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Same<Client.JsonModelRequestUsage, IsoDateTimes<Api.ModelRequestUsage>>
		>().toEqualTypeOf<true>()
	})
})
