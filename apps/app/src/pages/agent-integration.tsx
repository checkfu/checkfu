import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import type { JsonAgent } from "@checkfu/sdk/client"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { CopyButton } from "@checkfu/ui/copy-button"
import { Field } from "@checkfu/ui/field"
import { Textarea } from "@checkfu/ui/input"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { useState } from "react"
import { deploymentApiUrl, errorMessage } from "../api.ts"
import { integrationExamples, normalizeIntegrationUrl } from "../integration-examples.ts"
import type { IntegrationLanguage } from "../integration-examples.ts"
import { OptionPicker } from "../option-picker.tsx"
import { environmentChoices } from "../queries.ts"
import { selection } from "../selection.ts"

export function AgentIntegration({ agent }: { readonly agent: JsonAgent }) {
	const [language, setLanguage] = useState<IntegrationLanguage>("TypeScript")
	const [environmentId, setEnvironmentId] = useState<string>()
	const [task, setTask] = useState("Describe what you can help with.")
	const environments = useInfiniteQuery(environmentChoices)
	const endpoint = useQuery({
		queryKey: ["deployment", "api-url"],
		queryFn: deploymentApiUrl,
		select: (baseUrl) => {
			normalizeIntegrationUrl(baseUrl)
			return baseUrl
		},
	})
	const items = (environments.data?.pages.flatMap((page) => page.data) ?? []).filter(
		(environment) => environment.archived_at === null,
	)
	const environment = selection(items, environmentId)
	const hasTask = task.trim() !== ""
	const taskError =
		hasTask && task.length > MAX_MESSAGE_TEXT_LENGTH
			? `Enter up to ${MAX_MESSAGE_TEXT_LENGTH.toLocaleString("en-US")} UTF-16 code units.`
			: undefined
	const ready = endpoint.isSuccess && environment.id !== "" && hasTask && taskError === undefined
	const error = environments.error ?? endpoint.error
	return (
		<section
			aria-label="Integration examples"
			className="max-w-3xl space-y-4 rounded-lg border p-5"
		>
			<div>
				<h2 className="text-sm font-medium">Use with code</h2>
				<p className="mt-1 text-sm text-muted-foreground">
					Start a new session using agent v{agent.version}. Set CHECKFU_API_KEY in your local shell
					to the API key you use to sign in. Add any workspace resources or MCP credentials your
					application needs to the request.
				</p>
			</div>
			<OptionPicker
				label="Example environment"
				noun="environments"
				placeholder="Choose an environment"
				options={{
					items,
					pending: environments.isFetching,
					error: undefined,
					more: environments.hasNextPage ? () => void environments.fetchNextPage() : null,
				}}
				value={environment}
				onChange={setEnvironmentId}
				describe={(item) => item.name}
				showIdsForMatchingLabels
			/>
			{!environments.isPending && items.length === 0 && !environments.hasNextPage ? (
				<p className="text-sm text-muted-foreground">
					<Link to="/environments/new" className="underline">
						Create an environment
					</Link>{" "}
					to generate an example.
				</p>
			) : null}
			<Field label="Example task" error={taskError}>
				<Textarea rows={2} value={task} onChange={(event) => setTask(event.target.value)} />
			</Field>
			{error === null ? null : (
				<Callout tone="error">
					{errorMessage(error)}{" "}
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							void environments.refetch()
							void endpoint.refetch()
						}}
					>
						Retry
					</Button>
				</Callout>
			)}
			{environments.isPending || endpoint.isPending ? (
				<p role="status" className="text-sm text-muted-foreground">
					Loading examples…
				</p>
			) : null}
			{ready ? (
				<ExampleCode
					language={language}
					onLanguage={setLanguage}
					examples={integrationExamples({
						baseUrl: endpoint.data,
						agentId: agent.id,
						version: agent.version,
						environmentId: environment.id,
						task,
					})}
				/>
			) : null}
		</section>
	)
}

function ExampleCode({
	language,
	onLanguage,
	examples,
}: {
	readonly language: IntegrationLanguage
	readonly onLanguage: (language: IntegrationLanguage) => void
	readonly examples: Readonly<Record<IntegrationLanguage, string>>
}) {
	return (
		<div className="min-w-0 rounded-lg border bg-muted/30">
			<div className="flex items-center justify-between gap-2 border-b px-3 py-2">
				<div role="group" aria-label="Example language" className="flex gap-1">
					{(["TypeScript", "HTTP", "CLI"] as const).map((option) => (
						<Button
							key={option}
							size="sm"
							variant={language === option ? "outline" : "ghost"}
							aria-pressed={language === option}
							onClick={() => onLanguage(option)}
						>
							{option}
						</Button>
					))}
				</div>
				<CopyButton key={language} value={examples[language]} label={`Copy ${language} example`} />
			</div>
			<p className="border-b px-4 py-2 text-xs text-muted-foreground">
				{language === "TypeScript"
					? "Install @checkfu/sdk, save as start.mjs, then run node start.mjs."
					: language === "CLI"
						? "Install the Checkfu CLI, then paste into your shell."
						: "Paste into a shell with curl installed."}
			</p>
			<pre className="max-h-[32rem] overflow-auto p-4 text-control">
				<code>{examples[language]}</code>
			</pre>
		</div>
	)
}
