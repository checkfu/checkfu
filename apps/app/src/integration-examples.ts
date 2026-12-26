import type { CreateSessionBody } from "@checkfu/sdk/Api"
import { parseNormalizedApiUrl } from "@checkfu/sdk/Transport"

export type IntegrationLanguage = "TypeScript" | "HTTP" | "CLI"

const shell = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'"

export const normalizeIntegrationUrl = (baseUrl: string): string => {
	const parsed = parseNormalizedApiUrl(baseUrl)
	if (!parsed.ok) {
		throw new Error(parsed.message)
	}
	return parsed.url
}

export const integrationExamples = ({
	baseUrl,
	agentId,
	version,
	environmentId,
	task,
}: {
	readonly baseUrl: string
	readonly agentId: string
	readonly version: number
	/** Left out, the session runs in the workspace's default environment. */
	readonly environmentId?: string
	readonly task: string
}): Readonly<Record<IntegrationLanguage, string>> => {
	const url = normalizeIntegrationUrl(baseUrl)
	const body = {
		agent: { type: "agent", id: agentId, version },
		...(environmentId === undefined ? {} : { environment_id: environmentId }),
		initial_events: [{ type: "user.message", content: [{ type: "text", text: task }] }],
	} satisfies CreateSessionBody
	const json = JSON.stringify(body, null, 2)
	return {
		TypeScript: `import { Checkfu } from "@checkfu/sdk";

// Set CHECKFU_API_KEY in your shell before running this file.
const client = new Checkfu({
  baseURL: ${JSON.stringify(baseUrl)},
});

try {
  const session = await client.sessions.create(${json.replaceAll("\n", "\n  ")});
  console.log(session.id);
} finally {
  await client.close();
}
`,
		HTTP: `# Set CHECKFU_API_KEY in your shell before running this command.
curl --fail-with-body --silent --show-error \\
  ${shell(url + "/v1/sessions")} \\
  --header "Authorization: Bearer $CHECKFU_API_KEY" \\
  --json ${shell(json)}
`,
		CLI: `# Set CHECKFU_API_KEY in your shell before running this command.
checkfu --base-url ${shell(baseUrl)} --format json sessions create \\
  --agent ${shell(JSON.stringify(body.agent))} \\${environmentId === undefined ? "" : `\n  --environment-id ${shell(environmentId)} \\`}
  --initial-event ${shell(JSON.stringify(body.initial_events[0]))}
`,
	}
}
