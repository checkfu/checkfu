import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { font, space } from "@checkfu/ui/tokens.stylex"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { Button } from "@checkfu/ui/button"
import { Field } from "@checkfu/ui/field"
import { Input } from "@checkfu/ui/input"
import { useInfiniteQuery } from "@tanstack/react-query"
import type { ChangeEventHandler } from "react"
import { useDeferredValue, useId, useState } from "react"
import { modelSuggestionsQuery } from "./queries.ts"

const styles = stylex.create({
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.xs,
	},
	row: {
		display: "flex",
		alignItems: "center",
		gap: space.md,
		fontSize: font.xs,
		lineHeight: "1rem",
	},
})

export function ModelField({
	value,
	harness,
	onChange,
}: {
	readonly value: string
	readonly harness?: AgentHarness | undefined
	readonly onChange: ChangeEventHandler<HTMLInputElement>
}) {
	const optionsId = useId()
	const [active, setActive] = useState(false)
	const deferred = useDeferredValue(value)
	const query = useInfiniteQuery({
		...modelSuggestionsQuery(deferred.trim(), harness),
		enabled: active,
	})
	const current = active && deferred === value
	const ids = current
		? new Set(query.data?.pages.flatMap(({ data }) => data.map(({ id }) => id)))
		: new Set<string>()
	return (
		<div {...stylex.props(styles.stack)}>
			<Field
				label="Model"
				description="Choose a suggestion or enter a model ID configured for this deployment."
			>
				<Input
					required
					autoComplete="off"
					list={optionsId}
					value={value}
					onFocus={() => setActive(true)}
					onChange={onChange}
					xstyle={ui.code}
				/>
			</Field>
			<datalist id={optionsId}>
				{[...ids].map((id) => (
					<option key={id} value={id} />
				))}
			</datalist>
			{current && query.isError ? (
				<div {...stylex.props(styles.row)}>
					<span role="status">Could not load model suggestions.</span>
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() =>
							void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())
						}
					>
						Retry
					</Button>
				</div>
			) : null}
			{current && query.hasNextPage ? (
				<Button
					type="button"
					size="sm"
					variant="ghost"
					disabled={query.isFetchingNextPage}
					onClick={() => void query.fetchNextPage()}
				>
					Load more models
				</Button>
			) : null}
		</div>
	)
}
