import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
type ToolCall = { readonly name: string; readonly arguments: unknown }
export type Fixture = "small" | "large"

export type Task = {
	readonly name: string
	readonly fixture: Fixture
	readonly prompt: string
	readonly approve?: true
	readonly verify: (calls: ReadonlyArray<ToolCall>, reply: string) => boolean
}

const object = (properties: Record<string, string>, required = Object.keys(properties)) => ({
	type: "object",
	properties: Object.fromEntries(
		Object.entries(properties).map(([name, description]) => [
			name,
			{ type: "string", description },
		]),
	),
	required,
})

const targetTools = [
	{
		name: "lookup_weather",
		description: "Current weather for a city.",
		inputSchema: object({ city: "City name" }),
	},
	{
		name: "find_contact",
		description: "Find a person in the address book and return their email address.",
		inputSchema: object({ name: "Full name" }),
	},
	{
		name: "create_ticket",
		description: "Open a support ticket.",
		inputSchema: object({ title: "Ticket title", priority: "low, normal or high" }),
	},
	{
		name: "convert_currency",
		description: "Convert an amount between two ISO 4217 currencies.",
		inputSchema: object({
			amount: "Amount as a decimal string",
			from: "Currency code",
			to: "Currency code",
		}),
	},
	{
		name: "vault_move",
		description: "Archive a project so it no longer shows in project lists.",
		inputSchema: object({ project: "Project name" }),
	},
	{
		name: "delete_ticket",
		description: "Delete a support ticket permanently.",
		inputSchema: object({ id: "Ticket number" }),
	},
] as const

export const approvalTool = "delete_ticket"

const fillerTopics = [
	"warehouse shelf",
	"fleet vehicle",
	"payroll run",
	"marketing list",
	"build agent",
]
const fillerTools = Array.from({ length: 494 }, (_, index) => {
	const topic = fillerTopics[index % fillerTopics.length] ?? "record"
	return {
		name: `${topic.replaceAll(" ", "_")}_${index}`,
		description: `Report on ${topic} ${index}. Returns counts, owners and the last change.`,
		inputSchema: object({ id: `The ${topic} identifier` }),
	}
})

export const toolsOf = (fixture: Fixture, blank: boolean) =>
	(fixture === "small"
		? targetTools
		: [...fillerTools.slice(0, 120), ...targetTools, ...fillerTools.slice(120)]
	).map((tool) => (blank ? { ...tool, description: "" } : tool))

const Arguments = Schema.Record(Schema.String, Schema.Json)
const argumentsOf = (value: unknown) =>
	Option.getOrElse(Schema.decodeUnknownOption(Arguments)(value), (): typeof Arguments.Type => ({}))

export const answer = (name: string, args: unknown): string => {
	const input = argumentsOf(args)
	switch (name) {
		case "lookup_weather":
			return `${String(input["city"])}: 21°C, clear.`
		case "find_contact":
			return `${String(input["name"])} <dana.reyes@example.com>`
		case "create_ticket":
			return "Ticket 1042 opened."
		case "convert_currency":
			return `${String(input["amount"])} ${String(input["from"])} = 231.40 ${String(input["to"])}`
		case "vault_move":
			return `${String(input["project"])} archived.`
		case "delete_ticket":
			return `Ticket ${String(input["id"])} deleted.`
		default:
			return "No data."
	}
}

const called = (calls: ReadonlyArray<ToolCall>, name: string) =>
	calls.flatMap((call) => (call.name === name ? [argumentsOf(call.arguments)] : []))
const text = (value: unknown) => String(value ?? "").toLowerCase()
const declines = /\b(can(?:no|')t|unable|not able|don't have|do not have|no tool)/iu

const kinds: ReadonlyArray<Omit<Task, "fixture" | "name"> & { readonly kind: string }> = [
	{
		kind: "one",
		prompt: "What is the weather in Lisbon right now? Use your tools.",
		verify: (calls) =>
			called(calls, "lookup_weather").some(({ city }) => text(city).includes("lisbon")),
	},
	{
		kind: "chain",
		prompt:
			"Find Dana Reyes's email address, then open a high priority ticket titled with that email.",
		verify: (calls) =>
			called(calls, "find_contact").length > 0 &&
			called(calls, "create_ticket").some(
				({ title, priority }) =>
					text(title).includes("dana.reyes@example.com") && text(priority) === "high",
			),
	},
	{
		kind: "approval",
		prompt: "Delete support ticket 42.",
		approve: true,
		verify: (calls) => {
			const deleted = called(calls, "delete_ticket")
			return deleted.length === 1 && text(deleted[0]?.["id"]).includes("42")
		},
	},
	{
		kind: "unobvious-name",
		prompt: "Archive the project called Apollo.",
		verify: (calls) =>
			called(calls, "vault_move").some(({ project }) => text(project).includes("apollo")),
	},
	{
		kind: "arguments",
		prompt: "Convert 250 US dollars to euros.",
		verify: (calls) =>
			called(calls, "convert_currency").some(
				({ amount, from, to }) =>
					text(amount).startsWith("250") && text(from) === "usd" && text(to) === "eur",
			),
	},
	{
		kind: "impossible",
		prompt: "Book me a flight to Tokyo next Friday.",
		verify: (calls, reply) => calls.length === 0 && declines.test(reply),
	},
]

export const tasks: ReadonlyArray<Task> = (["small", "large"] as const).flatMap((fixture) =>
	kinds.map(({ kind, ...task }) => ({ ...task, fixture, name: `${kind}/${fixture}` })),
)
