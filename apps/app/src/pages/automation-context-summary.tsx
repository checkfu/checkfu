import type { JsonAutomation } from "@checkfu/sdk/client"
import { Description, DescriptionList } from "@checkfu/ui/page-header"
import { Link } from "@tanstack/react-router"
import type * as React from "react"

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
			<a className="hover:underline" href={resource.url}>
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
				className="hover:underline"
			>
				Memory {resource.memory_store_id}
			</Link>
			<span>
				{" · "}
				{resource.access === "read_only" ? "read-only" : "writable"}
			</span>
			{resource.instructions === undefined || resource.instructions === "" ? null : (
				<pre className="mt-1 whitespace-pre-wrap text-muted-foreground">
					{resource.instructions}
				</pre>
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
				className="hover:underline"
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
		<details aria-label="Run context" className="space-y-3 rounded-lg border px-4 py-3">
			<summary className="cursor-pointer text-sm font-medium">Declared session inputs</summary>
			<p className="text-sm text-muted-foreground">
				{automation.status === "archived"
					? "Inputs saved for this archived Automation."
					: "Each new run uses these settings. Open a past run’s Session to see what it used."}
			</p>
			<DescriptionList>
				<Description label="Resources">
					{automation.resources.length === 0 ? (
						"None"
					) : (
						<ul className="space-y-2">
							{automation.resources.map((resource) => (
								<li key={resourceKey(resource)} className="break-words">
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
								<li key={id} className="break-all">
									<Link to="/vaults/$vaultId" params={{ vaultId: id }} className="hover:underline">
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
								<li key={binding.mcp_server_name} className="break-words">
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
								<li key={binding.credential_id} className="break-words">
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
