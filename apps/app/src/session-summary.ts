import type { JsonSession } from "@checkfu/sdk/client"
import { shortId, timeAgo } from "@checkfu/ui/format"

export const sessionTitle = (session: { readonly title: string | null }): string | undefined =>
	session.title === null || session.title.trim() === "" ? undefined : session.title

/** What names a session wherever it is listed or linked: its title, or its short id. */
export const sessionLabel = (session: { readonly id: string; readonly title: string | null }) =>
	sessionTitle(session) ?? shortId(session.id)

export const sessionModelId = ({ runtime, overrides, agent }: JsonSession): string =>
	runtime?.model.id ?? overrides?.model?.id ?? agent.model.id

export const hasSessionToolOverrides = (overrides: JsonSession["overrides"]) =>
	overrides?.mcp_servers !== undefined || overrides?.tools !== undefined

const clock = (iso: string) =>
	new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })

export const machineLabel = (machine: NonNullable<JsonSession["machine"]>): string => {
	switch (machine.state) {
		case "asleep":
			return "Asleep"
		case "unknown":
			return machine.runner_seen_at === null
				? "Unknown: no call of its runner is known"
				: `Unknown: its runner last called ${timeAgo(machine.runner_seen_at)}`
		case "unreadable":
			return "Unreadable: its state could not be read"
		case "awake": {
			const until = machine.sleeps_at === null ? undefined : clock(machine.sleeps_at)
			switch (machine.reason) {
				case "command":
					return "Awake: starting or running a command"
				case "background_process":
					return `Awake: a background process holds it${until === undefined ? "" : `, until ${until} at the latest`}`
				case "idle_timer":
					return `Awake: waits for more work${until === undefined ? "" : `, sleeps at ${until}`}`
			}
		}
	}
}

export const serviceLabel = ({
	name,
	state,
	restarts,
}: NonNullable<JsonSession["services"]>[number]): string =>
	`${name}: ${state}${restarts === 0 ? "" : `, restarted ${restarts === 1 ? "once" : `${restarts} times`}`}`

/** Whether the session can change without a new event: something runs, or its machine is not asleep. */
export const changesWithoutEvents = ({ archived_at, settled, machine }: JsonSession): boolean =>
	archived_at === null &&
	(settled === false || (machine !== undefined && machine.state !== "asleep"))
