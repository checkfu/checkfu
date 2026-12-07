import * as Schema from "effect/Schema"

export const MAX_OAUTH_EPOCH = 9_007_199_254_740_991

export const OAuthEpoch = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(0),
	Schema.isLessThanOrEqualTo(MAX_OAUTH_EPOCH),
)

export const OAuthLifecycle = Schema.Struct({
	phase: Schema.Literals(["static", "authorizing", "ready", "refreshing", "reauthorize", "erased"]),
	epoch: OAuthEpoch,
})
export type OAuthLifecycle = typeof OAuthLifecycle.Type

export const initialOAuthGrant: OAuthLifecycle = { phase: "static", epoch: 0 }

export const oauthAuthorizationStarted = (state: OAuthLifecycle): OAuthLifecycle =>
	state.phase === "erased" || state.epoch === MAX_OAUTH_EPOCH
		? state
		: { phase: "authorizing", epoch: state.epoch + 1 }

export const oauthAuthorizationCommitted = (state: OAuthLifecycle, epoch: number): OAuthLifecycle =>
	state.phase === "authorizing" && state.epoch === epoch ? { ...state, phase: "ready" } : state

export const oauthReconnected = (state: OAuthLifecycle): OAuthLifecycle =>
	(state.phase === "ready" || state.phase === "refreshing" || state.phase === "reauthorize") &&
	state.epoch < MAX_OAUTH_EPOCH
		? { phase: "ready", epoch: state.epoch + 1 }
		: state

export const oauthRefreshStarted = (state: OAuthLifecycle, epoch: number): OAuthLifecycle =>
	state.phase !== "ready" || state.epoch !== epoch || state.epoch === MAX_OAUTH_EPOCH
		? state
		: { phase: "refreshing", epoch: state.epoch + 1 }

export const oauthRefreshCommitted = (state: OAuthLifecycle, epoch: number): OAuthLifecycle =>
	state.phase === "refreshing" && state.epoch === epoch ? { ...state, phase: "ready" } : state

export const oauthGrantLost = (state: OAuthLifecycle, epoch: number): OAuthLifecycle =>
	state.epoch === epoch &&
	(state.phase === "ready" || state.phase === "refreshing" || state.phase === "authorizing")
		? { ...state, phase: "reauthorize" }
		: state

export const oauthGrantReplaced = (state: OAuthLifecycle): OAuthLifecycle =>
	state.phase === "erased"
		? state
		: state.epoch === MAX_OAUTH_EPOCH
			? { ...state, phase: "erased" }
			: { phase: "static", epoch: state.epoch + 1 }

export const oauthGrantErased = (state: OAuthLifecycle): OAuthLifecycle =>
	state.phase === "erased" ? state : { ...state, phase: "erased" }
