import * as Context from "effect/Context"
import * as HttpApi from "effect/http-api/HttpApi"
import { CheckfuApi, SessionTokenAccess } from "./Api.ts"

interface ApiRoute {
	readonly method: string
	readonly segments: ReadonlyArray<string>
	readonly sessionToken: boolean
}

const matches = (segments: ReadonlyArray<string>, path: string) => {
	const parts = path.split("/")
	return (
		parts.length === segments.length &&
		segments.every((segment, at) =>
			segment.startsWith(":") ? parts[at] !== "" : parts[at] === segment,
		)
	)
}

/** The API's own routes, with whether a session token may call each. */
const apiRoutes: ReadonlyArray<ApiRoute> = (() => {
	const routes: Array<ApiRoute> = []
	HttpApi.reflect(CheckfuApi, {
		onGroup: () => undefined,
		onEndpoint: ({ endpoint }) => {
			routes.push({
				method: endpoint.method,
				segments: endpoint.path.split("/"),
				sessionToken: Context.getOption(endpoint.annotations, SessionTokenAccess)._tag === "Some",
			})
		},
	})
	return routes
})()

const methodsAt = (path: string, among: (route: ApiRoute) => boolean): ReadonlyArray<string> => [
	...new Set(
		apiRoutes.flatMap((route) =>
			among(route) && matches(route.segments, path) ? [route.method] : [],
		),
	),
]

/** The methods the API has at a path; none when no route has that path. */
export const routeMethods = (path: string) => methodsAt(path, () => true)

/** The methods a session token may call at a path; none outside the session token routes. */
export const sessionTokenMethods = (path: string) =>
	methodsAt(path, ({ sessionToken }) => sessionToken)
