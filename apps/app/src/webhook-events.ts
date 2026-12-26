import { WEBHOOK_EVENT_TYPES } from "@checkfu/sdk/Schemas"

type WebhookEventName = (typeof WEBHOOK_EVENT_TYPES)[number]
type Resource = WebhookEventName extends `${infer Name}.${string}` ? Name : never

const RESOURCE_GROUPS = {
	automation_run: "Automation runs",
	session: "Sessions",
	workspace: "Sessions",
	automation: "Automations",
	inbound_channel: "Channels",
	budget: "Budgets",
	eval_run: "Eval runs",
	agent: "Agents",
	model: "Agents",
	environment: "Environments",
	artifact: "Artifacts",
	file: "Files",
	memory_store: "Memory stores",
	vault: "Vaults",
	vault_credential: "Vaults",
	webhook: "Webhooks",
} as const satisfies Record<Resource, string>

/** When each event is sent, in one sentence. */
const WEBHOOK_EVENT_TEXT: Readonly<Record<WebhookEventName, string>> = {
	"automation_run.started": "An Automation run starts.",
	"automation_run.waiting": "An Automation run waits, for example for an approval.",
	"automation_run.succeeded":
		"An Automation run finishes. If it started a Session, the Session's turn can still fail: choose session.status_idled too.",
	"automation_run.failed":
		"An Automation run fails. A turn that fails in a Session sends session.status_idled instead.",
	"automation_run.skipped": "An Automation run stops because its path has no next step.",
	"automation_run.cancelled": "An Automation run is cancelled.",
	"session.status_run_started": "A turn starts in a Session.",
	"session.status_idled":
		"A turn ends or fails, or the Agent waits for you, for example to allow a tool call. Read the Session to see which.",
	"session.status_terminated": "A Session ends for good and takes no more messages.",
	"session.outputs_recorded": "The files a turn left as output are saved.",
	"session.forked": "A new Session is made from an earlier one.",
	"workspace.checkpoint": "A Session's workspace is saved when a turn ends or pauses.",
	"workspace.restored": "A Session's workspace is put back to an earlier state.",
	"automation.created": "An Automation is created.",
	"automation.updated": "An Automation is changed.",
	"automation.paused": "An Automation is paused, by a person or after a run.",
	"automation.unpaused": "A paused Automation is turned on again.",
	"automation.archived": "An Automation is archived.",
	"inbound_channel.delivery_failed": "A channel could not handle a message or send its reply.",
	"inbound_channel.identity_created": "A channel's sender gets an identity.",
	"budget.threshold_reached": "Use reaches a Budget's soft limit.",
	"budget.exceeded": "Use reaches a Budget's hard limit.",
	"eval_run.completed": "All cases of an Eval run have a result.",
	"agent.created": "An Agent is created.",
	"agent.updated": "An Agent is changed.",
	"agent.archived": "An Agent is archived.",
	"model.retiring": "A provider will soon stop serving a model that an Agent uses.",
	"environment.created": "An Environment is created.",
	"environment.updated": "An Environment is changed.",
	"environment.archived": "An Environment is archived.",
	"environment.deleted": "An Environment is deleted.",
	"artifact.created": "An Artifact is created.",
	"artifact.version_added": "An Artifact gets a new version.",
	"artifact.deleted": "An Artifact is deleted.",
	"file.created": "A File is saved.",
	"file.deleted": "A File is deleted.",
	"memory_store.created": "A Memory store is created.",
	"memory_store.archived": "A Memory store is archived.",
	"memory_store.deleted": "A Memory store is deleted.",
	"vault.created": "A Vault is created.",
	"vault.archived": "A Vault is archived.",
	"vault.deleted": "A Vault is deleted.",
	"vault_credential.created": "A credential is added to a Vault.",
	"vault_credential.archived": "A credential in a Vault is archived.",
	"vault_credential.deleted": "A credential is deleted from a Vault.",
	"vault_credential.reconnect_required":
		"A connected account no longer works until its owner signs in again.",
	"webhook.disabled":
		"Another endpoint is turned off because its deliveries failed. An endpoint never hears this about itself.",
	"webhook.test": "You send a test. An endpoint gets its tests without this choice too.",
}

interface WebhookEventChoice {
	readonly event: WebhookEventName
	readonly text: string
}

/** The events by what they are about, limited to those that hold every word of the search or are chosen. */
export const webhookEventGroups = (
	search: string,
	chosen: ReadonlyArray<string>,
): ReadonlyArray<{
	readonly title: string
	readonly choices: ReadonlyArray<WebhookEventChoice>
}> => {
	const words = search.toLowerCase().split(/\s+/u).filter(Boolean)
	const choices = Object.entries(RESOURCE_GROUPS)
		.flatMap(([resource, title]) =>
			WEBHOOK_EVENT_TYPES.filter((event) => event.startsWith(`${resource}.`)).map((event) => ({
				event,
				text: WEBHOOK_EVENT_TEXT[event],
				title,
			})),
		)
		.filter(({ event, text, title }) => {
			const searched = `${title} ${event} ${text}`.toLowerCase()
			return chosen.includes(event) || words.every((word) => searched.includes(word))
		})
	return [...new Set(Object.values(RESOURCE_GROUPS))].flatMap((title) => {
		const members = choices.filter((choice) => choice.title === title)
		return members.length === 0 ? [] : [{ title, choices: members }]
	})
}
