import { Button, Callout } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { Command, Query } from "effect/ui"
import { AsyncResult } from "effect/reactivity"
import { dashboardFetch } from "../dashboard-fetch.ts"
import { valueOf } from "./query-result.ts"

const Verified = Schema.Struct({
	permissions: Schema.optionalKey(
		Schema.Struct({ workspace_default_models_write: Schema.Boolean }),
	),
	role: Schema.optionalKey(Schema.Literals(["viewer", "member", "admin", "owner"])),
})
const decodeVerified = Schema.decodeUnknownSync(Verified)

/** The signed-in person's role. It is asked for again on each visit, since it can change. */
export class ReadRole extends Query.Service<ReadRole>()("dashboard/ReadRole", {
	args: { visit: Schema.Int },
	success: Verified,
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async (signal) => {
				const response = await dashboardFetch("/v1/auth/verify", { signal })
				if (!response.ok) {
					throw new Error("Could not verify workspace access.")
				}
				return decodeVerified(await response.json())
			},
			catch: String,
		}),
	)
}

export class RetryRole extends Command.Service<RetryRole>()("dashboard/RetryRole", {
	args: { visit: Schema.Int },
	invalidates: (args) => [ReadRole.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

type RoleResult = AsyncResult.AsyncResult<typeof Verified.Type, string>

export const isViewer = (role: RoleResult) => valueOf(role)?.role === "viewer"
/** False until the role is known, so that a control a viewer cannot use does not flash up. */
export const mayWrite = (role: RoleResult) => AsyncResult.isSuccess(role) && !isViewer(role)
/** Whether the role may change what only an admin or owner may. False until the role is known. */
export const mayAdminister = (role: RoleResult) =>
	mayWrite(role) && valueOf(role)?.role !== "member"

/** Older deployments omit both the permission and, for root keys, the role. */
export const mayChangeDefaultModels = (role: RoleResult) =>
	AsyncResult.isSuccess(role) &&
	(role.value.permissions?.workspace_default_models_write ?? role.value.role === undefined)

export const accessFailure = <M>(h: Html.H<M>, role: RoleResult, retry: M) =>
	AsyncResult.isFailure(role)
		? Callout(h, "error", [
				"Could not verify workspace access. ",
				Button(h, { size: "sm", variant: "outline" })
					.disabled(role.waiting)
					.on("click", retry)
					.children(role.waiting ? "Checking workspace access…" : "Retry access check"),
			])
		: null
