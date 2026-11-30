import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Select } from "@checkfu/ui/input"
import { useInfiniteQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { checkfu, isSignedOut } from "../api.ts"

export default function SavedFilePicker({
	excluded,
	onChoose,
}: {
	readonly excluded: ReadonlySet<string>
	readonly onChoose: (id: string) => void
}): React.JSX.Element {
	const query = useInfiniteQuery({
		queryKey: ["files", "choices", "list"],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam, signal }) => checkfu.files.list(pageParam, signal),
		getNextPageParam: (page) => page.next_page ?? undefined,
		retry: false,
	})
	const options = new Map(
		query.data?.pages.flatMap(({ data }) =>
			data.flatMap((file) => (excluded.has(file.id) ? [] : [[file.id, file] as const])),
		),
	)
	return (
		<div className="space-y-2">
			{query.isPending ? <p role="status">Loading saved Files…</p> : null}
			{options.size > 0 ? (
				<Field label="Saved File">
					<Select
						value=""
						onChange={(event) => {
							const id = event.target.value
							if (options.has(id)) {
								onChoose(id)
							}
						}}
					>
						<option value="" disabled>
							Choose a saved File
						</option>
						{[...options.values()].map((file) => (
							<option key={file.id} value={file.id}>
								{file.filename} · {file.size} bytes ·{" "}
								{file.origin.type === "session" ? "Session output" : "Upload"} · {file.id}
							</option>
						))}
					</Select>
				</Field>
			) : null}
			{query.hasNextPage ? (
				<Button
					type="button"
					size="sm"
					variant="ghost"
					disabled={query.isFetchingNextPage}
					onClick={() => void query.fetchNextPage()}
				>
					Load more Files
				</Button>
			) : null}
			{query.isSuccess && !query.hasNextPage && options.size === 0 ? (
				<p>No saved Files to add.</p>
			) : null}
			{query.isError ? (
				<Callout tone="error">
					{isSignedOut(query.error) ? (
						<Link to="/sign-in" target="_blank" rel="noopener" className="underline">
							Sign in again
						</Link>
					) : (
						"Could not load saved Files."
					)}{" "}
					<button
						type="button"
						className="underline"
						onClick={() =>
							void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())
						}
					>
						Retry File list
					</button>
				</Callout>
			) : null}
		</div>
	)
}
