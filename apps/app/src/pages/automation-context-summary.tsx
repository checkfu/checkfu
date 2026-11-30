import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { Description, DescriptionList } from "@checkfu/ui/page-header"
import { Link } from "@tanstack/react-router"
import type * as React from "react"

const styles = stylex.create({
	preformatted: {
		marginTop: space.xs,
		whiteSpace: "pre-wrap",
		color: color.mutedText,
	},
	details: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		paddingInline: space.xl,
		paddingBlock: space.lg,
	},
	summary: {
		cursor: "pointer",
		fontSize: font.sm,
		lineHeight: "1.25rem",
		fontWeight: 500,
	},
	list: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
	item: {
		overflowWrap: "break-word",
	},
})

type Resource = JsonAutomation["resources"][number]

const resourceKey = (resource: Resource) => {
	switch (resource.type) {
		case "github_repository":
			return `repository:${resource.url}:${resource.mount_path ?? ""}`
		case "memory_store":
			return `memory:${resource.memory_store_id}`
		case "file":
			return `file:${resource.file_id}:${resource.mount_path ?? ""}`
		case "artifact":
			return `artifact:${resource.artifact_id}:${resource.mount_path ?? ""}`
		case "skill":
			return `skill:${resource.artifact_id}`
	}
}

function RepositorySummary({
	resource,
}: {
	readonly resource: Extract<Resource, { readonly type: "github_repository" }>
}): React.JSX.Element {
	return (
		<>
			<a {...stylex.props(ui.link)} href={resource.url}>
				{resource.url}
			</a>
			{resource.checkout === undefined || resource.checkout === null ? null : (
				<span>
					{" · "}
					{resource.checkout.type === "branch" ? resource.checkout.name : resource.checkout.sha}
				</span>
			)}
			<span>
				{" · "}
				{resource.access === "read_only" ? "read-only" : "writable"}
			</span>
			{resource.mount_path === undefined ? null : (
				<span>
					{" · "}
					{resource.mount_path}
				</span>
			)}
		</>
	)
}

function MemorySummary({
	resource,
}: {
	readonly resource: Extract<Resource, { readonly type: "memory_store" }>
}): React.JSX.Element {
	return (
		<>
			<Link
				to="/memory-stores/$memoryStoreId"
				params={{ memoryStoreId: resource.memory_store_id }}
				{...stylex.props(ui.link)}
			>
				Memory {resource.memory_store_id}
			</Link>
			<span>
				{" · "}
				{resource.access === "read_only" ? "read-only" : "writable"}
			</span>
			{resource.instructions === undefined || resource.instructions === "" ? null : (
				<pre {...stylex.props(styles.preformatted)}>{resource.instructions}</pre>
			)}
		</>
	)
}

function FileSummary({
	resource,
}: {
	readonly resource: Extract<Resource, { readonly type: "file" }>
}): React.JSX.Element {
	return (
		<>
			<span>File {resource.file_id}</span>
			<span>
				{" · read-only"}
				{resource.mount_path === undefined ? "" : ` · ${resource.mount_path}`}
			</span>
		</>
	)
}

function ArtifactSummary({
	resource,
}: {
	readonly resource: Extract<Resource, { readonly type: "artifact" | "skill" }>
}): React.JSX.Element {
	return (
		<>
			<Link
				to="/artifacts/$artifactId"
				params={{ artifactId: resource.artifact_id }}
				{...stylex.props(ui.link)}
			>
				{resource.type === "skill" ? "Skill" : "Artifact"} {resource.artifact_id}
			</Link>
			<span>
				{resource.version === undefined
					? " · current version when the run starts"
					: ` · pinned to v${resource.version}`}
			</span>
			{resource.type === "artifact" && resource.mount_path !== undefined ? (
				<span>
					{" · "}
					{resource.mount_path}
				</span>
			) : null}
		</>
	)
}

function ResourceSummary({ resource }: { readonly resource: Resource }): React.JSX.Element {
	switch (resource.type) {
		case "github_repository":
			return <RepositorySummary resource={resource} />
		case "memory_store":
			return <MemorySummary resource={resource} />
		case "file":
			return <FileSummary resource={resource} />
		case "artifact":
		case "skill":
			return <ArtifactSummary resource={resource} />
	}
}

export function AutomationContextSummary({
	automation,
}: {
	readonly automation: JsonAutomation
}): React.JSX.Element {
	return (
		<details aria-label="Run context" {...stylex.props(styles.details)}>
			<summary {...stylex.props(styles.summary)}>Declared session inputs</summary>
			<p {...stylex.props(ui.hint)}>
				{automation.status === "archived"
					? "Inputs saved for this archived Automation."
					: "Each new run uses these settings. Open a past run’s Session to see what it used."}
			</p>
			<DescriptionList>
				<Description label="Resources">
					{automation.resources.length === 0 ? (
						"None"
					) : (
						<ul {...stylex.props(styles.list)}>
							{automation.resources.map((resource) => (
								<li key={resourceKey(resource)} {...stylex.props(styles.item)}>
									<ResourceSummary resource={resource} />
								</li>
							))}
						</ul>
					)}
				</Description>
				<Description label="Vaults">
					{automation.vault_ids.length === 0 ? (
						"None"
					) : (
						<ul>
							{[...new Set(automation.vault_ids)].map((id) => (
								<li key={id} {...stylex.props(ui.breakAnywhere)}>
									<Link to="/vaults/$vaultId" params={{ vaultId: id }} {...stylex.props(ui.link)}>
										{id}
									</Link>
								</li>
							))}
						</ul>
					)}
				</Description>
				<Description label="MCP credentials">
					{automation.mcp_server_credentials.length === 0 ? (
						"No explicit bindings. Match from the chosen Vaults."
					) : (
						<ul>
							{automation.mcp_server_credentials.map((binding) => (
								<li key={binding.mcp_server_name} {...stylex.props(styles.item)}>
									{binding.mcp_server_name}
									{" · "}
									{binding.credential_id}
								</li>
							))}
						</ul>
					)}
				</Description>
				<Description label="Machine credentials">
					{automation.machine_credentials.length === 0 ? (
						"None"
					) : (
						<ul>
							{automation.machine_credentials.map((binding) => (
								<li key={binding.credential_id} {...stylex.props(styles.item)}>
									{binding.credential_id}
									{binding.env === undefined ? null : <> · ${binding.env}</>}
								</li>
							))}
						</ul>
					)}
				</Description>
				<Description label="Application tools">
					{automation.custom_tools === "wait"
						? "Wait for the application to return a custom tool result."
						: "Refuse custom tool calls that need an application response."}
				</Description>
			</DescriptionList>
		</details>
	)
}
