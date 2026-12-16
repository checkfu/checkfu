import type { RewindTarget } from "./RewindDeploy.ts"

/**
 * What the deployer's tool reads from Cloudflare's listings (KIR-287): which Durable Object
 * namespaces belong to a stage, and the ids of the objects in one. Pure, so that it is tested on
 * the shapes Cloudflare answers with.
 */
export interface Namespace {
	readonly id: string
	readonly class: string
	readonly script: string
}

/** The stage's own scripts are named `checkfu-<worker>-<stage>-<suffix>`: a stage is matched whole. */
export const inStage = (script: string, stage: string): boolean =>
	script.includes(`-${stage}-`) || script.endsWith(`-${stage}`)

export const namespacesOf = (
	listed: ReadonlyArray<{ readonly id: string; readonly class: string; readonly script: string }>,
	stage: string,
): ReadonlyArray<Namespace> =>
	listed
		.filter((one) => inStage(one.script, stage))
		.map(({ id, class: name, script }) => ({ id, class: name, script }))

export const targetsOf = (
	namespace: Namespace,
	objects: ReadonlyArray<{ readonly id: string }>,
): ReadonlyArray<RewindTarget> => objects.map(({ id }) => ({ class: namespace.class, id }))

/** A session or run that is going: the window waits while any is. A run waiting on a person is not going, but is said. */
export const GOING_RUN = ["queued", "running", "started"] as const

export const busyOf = (
	sessions: ReadonlyArray<{ readonly id: string; readonly status: string }>,
	runs: ReadonlyArray<{ readonly id: string; readonly status: string }>,
): { readonly going: ReadonlyArray<string>; readonly waiting: ReadonlyArray<string> } => ({
	going: [
		...sessions.filter((one) => one.status === "running").map((one) => `session ${one.id} running`),
		...runs
			.filter((one) => (GOING_RUN as ReadonlyArray<string>).includes(one.status))
			.map((one) => `run ${one.id} ${one.status}`),
	],
	waiting: runs
		.filter((one) => one.status === "waiting")
		.map((one) => `run ${one.id} waiting on a person`),
})
