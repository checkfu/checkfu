import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { dashboardOrigin } from "../BrowserLogin.ts"
import { configError } from "../Errors.ts"
import { readIfPresent, writePrivate } from "../PrivateFile.ts"
import { writeStderrLine } from "../TerminalOutput.ts"

const parse = Schema.decodeOption(Schema.fromJsonString(Schema.JsonObject))
const serverMap = Schema.decodeUnknownOption(Schema.JsonObject)
const add = Command.make(
	"add",
	{
		client: Argument.String("client").pipe(
			Argument.withDescription("Path to a client JSON configuration with an mcpServers object"),
		),
		dashboard: Flag.String("dashboard").pipe(
			Flag.withDescription("Dashboard origin serving OAuth and MCP"),
		),
	},
	({ client, dashboard }) =>
		Effect.gen(function* () {
			const url = (yield* dashboardOrigin(dashboard)) + "/mcp"
			const current = Option.getOrUndefined(
				parse(Option.getOrElse(yield* readIfPresent(client), () => "{}")),
			)
			const servers = Option.getOrUndefined(
				serverMap(current?.["mcpServers"] === undefined ? {} : current["mcpServers"]),
			)
			if (!current || servers === undefined) {
				return yield* configError("Expected a JSON client configuration with an mcpServers object.")
			}
			if (Object.hasOwn(servers, "checkfu")) {
				return yield* configError("The client already has a checkfu entry.")
			}
			yield* writePrivate(
				client,
				JSON.stringify(
					{ ...current, mcpServers: { ...servers, checkfu: { type: "http", url } } },
					null,
					2,
				) + "\n",
			)
			yield* writeStderrLine(
				"Added " + url + " to " + client + ". Connect in your client to approve access.",
			)
		}),
).pipe(Command.withDescription("Add Checkfu to a local MCP client without storing a key"))
export const mcpCommand = Command.make("mcp").pipe(
	Command.withDescription("Configure MCP clients"),
	Command.withSubcommands([add]),
)
