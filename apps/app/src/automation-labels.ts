import type { JsonAutomation } from "@checkfu/sdk/client"

export const messageOf = (automation: Pick<JsonAutomation, "initial_events">): string =>
	(automation.initial_events ?? [])
		.flatMap((event) => event.content)
		.map((block) => block.text)
		.join("\n")

export const cronExpressionDescription =
	"Use five fields for minutes or six with seconds first. For weekdays at 9 AM, use 0 9 * * 1-5."

const idle = "any Session in this workspace goes idle"
const PLATFORM_EVENT_TEXT = new Map([
	["session.status_idled", idle],
	["session.status_idle", idle],
	["session.status_terminated", "any Session in this workspace ends"],
	["session.outputs_recorded", "a turn of any Session in this workspace saves files"],
])

/** What starts a run of an Automation that platform events trigger, as a sentence. */
export const platformEventsSentence = (events: ReadonlyArray<string>): string =>
	`Runs when ${[...new Set(events.map((event) => PLATFORM_EVENT_TEXT.get(event) ?? `the ${event} event happens`))].join(" or ")}.`
