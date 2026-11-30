import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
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

const styles = stylex.create({
	section: {
		maxWidth: "48rem",
		display: "flex",
		flexDirection: "column",
		rowGap: space.xl,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.page,
	},
	description: {
		marginTop: space.xs,
		fontSize: font.sm,
		lineHeight: "1.25rem",
		color: color.mutedText,
	},
	panel: {
		minWidth: "0",
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 30%, transparent)`,
	},
	toolbar: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
		borderBottomStyle: "solid",
		borderBottomWidth: 1,
		borderBottomColor: color.border,
		paddingInline: space.lg,
		paddingBlock: space.md,
	},
	row: {
		display: "flex",
		gap: space.xs,
	},
	exampleInstructions: {
		borderBottomStyle: "solid",
		borderBottomWidth: 1,
		borderBottomColor: color.border,
		paddingInline: space.xl,
		paddingBlock: space.md,
		fontSize: font.xs,
		lineHeight: "1rem",
		color: color.mutedText,
	},
	preview: {
		maxHeight: "32rem",
		overflow: "auto",
		padding: space.xl,
		fontSize: font.control,
	},
})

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
		<section aria-label="Integration examples" {...stylex.props(styles.section)}>
			<div>
				<h2 {...stylex.props(ui.label)}>Use with code</h2>
				<p {...stylex.props(styles.description)}>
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
				<p {...stylex.props(ui.hint)}>
					<Link to="/environments/new" {...stylex.props(ui.underlined)}>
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
				<p role="status" {...stylex.props(ui.hint)}>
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
		<div {...stylex.props(styles.panel)}>
			<div {...stylex.props(styles.toolbar)}>
				<div role="group" aria-label="Example language" {...stylex.props(styles.row)}>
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
			<p {...stylex.props(styles.exampleInstructions)}>
				{language === "TypeScript"
					? "Install @checkfu/sdk, save as start.mjs, then run node start.mjs."
					: language === "CLI"
						? "Install the Checkfu CLI, then paste into your shell."
						: "Paste into a shell with curl installed."}
			</p>
			<pre {...stylex.props(styles.preview)}>
				<code>{examples[language]}</code>
			</pre>
		</div>
	)
}
