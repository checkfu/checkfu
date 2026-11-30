import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"
import { createFileRoute } from "@tanstack/react-router"
import { artifactSearch } from "../../../page-search.ts"
import { ArtifactPage } from "../../../pages/artifacts.tsx"
import { artifactQuery, artifactVersionQuery } from "../../../queries.ts"

export const Route = createFileRoute("/_app/artifacts/$artifactId")({
	beforeLoad: openEffectScreen,
	validateSearch: artifactSearch,
	loaderDeps: ({ search }) => ({ version: search.version }),
	loader:
		import.meta.env.MODE === "test"
			? ({ context, params, deps }) =>
					Promise.all([
						context.queryClient.ensureQueryData(artifactQuery(params.artifactId)),
						deps.version === undefined
							? undefined
							: context.queryClient.prefetchQuery(
									artifactVersionQuery(params.artifactId, deps.version),
								),
					])
			: () => undefined,
	component: import.meta.env.MODE === "test" ? ArtifactPage : () => null,
})
