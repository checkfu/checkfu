import type { Forge } from "@cloudflare/forge"
import { buildSurfaceCatalog } from "./SurfaceCatalog.ts"
import type { GeneratedFile, SurfaceOperation } from "./SurfaceCatalog.ts"

const toSnake = (name: string): string =>
	name
		.replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replaceAll(/[^A-Za-z0-9_]/g, "_")
		.toLowerCase()

const pyString = (value: string): string => JSON.stringify(value)

const renderRoutesPy = (operations: ReadonlyArray<SurfaceOperation>): string => {
	const lines = [
		'"""Generated Checkfu API route table from OpenAPI via @cloudflare/forge."""',
		"",
		"from __future__ import annotations",
		"",
		"from typing import NamedTuple",
		"",
		"",
		"class RouteSpec(NamedTuple):",
		"    operation_id: str",
		"    method: str",
		"    path: str",
		"    has_body: bool",
		"    is_stream: bool",
		"",
		"",
		"ROUTES: dict[str, RouteSpec] = {",
	]
	for (const op of operations) {
		lines.push(
			`    ${pyString(op.operationId)}: RouteSpec(${pyString(op.operationId)}, ${pyString(op.httpMethod)}, ${pyString(op.path)}, ${op.hasBody ? "True" : "False"}, ${op.kind === "sse" ? "True" : "False"}),`,
		)
	}
	lines.push("}", "")
	return lines.join("\n")
}

const renderClientPy = (operations: ReadonlyArray<SurfaceOperation>): string => {
	const grouped = new Map<string, Array<SurfaceOperation>>()
	for (const op of operations) {
		const root = toSnake(op.operationId.split(".")[0] ?? "misc")
		const list = grouped.get(root) ?? []
		list.push(op)
		grouped.set(root, list)
	}

	const lines = [
		'"""Checkfu Python SDK generated from OpenAPI via @cloudflare/forge."""',
		"",
		"from __future__ import annotations",
		"",
		"import json",
		"import os",
		"import urllib.error",
		"import urllib.parse",
		"import urllib.request",
		"from typing import Any, Callable",
		"",
		"from .routes import ROUTES",
		"",
		'DEFAULT_BASE_URL = "https://api.checkfu.com"',
		"",
		"",
		"class CheckfuError(Exception):",
		"    def __init__(self, status: int, message: str, payload: Any = None) -> None:",
		"        super().__init__(f'HTTP {status}: {message}')",
		"        self.status = status",
		"        self.payload = payload",
		"",
		"",
		"class Checkfu:",
		'    """Zero-dependency Python client for the Checkfu API."""',
		"",
		"    def __init__(",
		"        self,",
		"        api_key: str | None = None,",
		"        base_url: str | None = None,",
		"        timeout: float = 60.0,",
		"    ) -> None:",
		'        self.api_key = api_key or os.environ.get("CHECKFU_API_KEY", "")',
		'        self.base_url = (base_url or os.environ.get("CHECKFU_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")',
		"        self.timeout = timeout",
		"",
		"    def request(",
		"        self,",
		"        operation_id: str,",
		"        *,",
		"        path_params: dict[str, str] | None = None,",
		"        query: dict[str, Any] | None = None,",
		"        body: Any = None,",
		"        idempotency_key: str | None = None,",
		"    ) -> Any:",
		"        spec = ROUTES[operation_id]",
		"        path = spec.path",
		"        for key, value in (path_params or {}).items():",
		'            path = path.replace("{" + key + "}", urllib.parse.quote(str(value), safe=""))',
		"        url = self.base_url + path",
		"        if query:",
		"            encoded = urllib.parse.urlencode([(k, v) for k, v in query.items() if v is not None])",
		"            if encoded:",
		'                url = f"{url}?{encoded}"',
		"        headers = {",
		'            "Accept": "application/json",',
		'            "User-Agent": "checkfu-python/0.1.0",',
		"        }",
		"        if self.api_key:",
		'            headers["Authorization"] = f"Bearer {self.api_key}"',
		"        if idempotency_key:",
		'            headers["Idempotency-Key"] = idempotency_key',
		"        data: bytes | None = None",
		"        if body is not None:",
		'            headers["Content-Type"] = "application/json"',
		'            data = json.dumps(body).encode("utf-8")',
		"        req = urllib.request.Request(url, data=data, headers=headers, method=spec.method)",
		"        try:",
		"            with urllib.request.urlopen(req, timeout=self.timeout) as resp:",
		"                raw = resp.read()",
		"                if not raw:",
		"                    return None",
		'                return json.loads(raw.decode("utf-8"))',
		"        except urllib.error.HTTPError as err:",
		"            raw = err.read()",
		"            try:",
		'                payload = json.loads(raw.decode("utf-8")) if raw else None',
		"            except Exception:",
		'                payload = raw.decode("utf-8", errors="replace")',
		"            raise CheckfuError(err.code, str(err.reason), payload) from err",
		"",
		"    def run(",
		"        self,",
		"        prompt: str,",
		"        *,",
		"        agent: str,",
		"        environment_id: str | None = None,",
		"        tools: dict[str, Callable[[Any], Any]] | None = None,",
		"    ) -> dict[str, Any]:",
		'        """Create a session (using default environment if omitted) and send a user prompt."""',
		'        session_body: dict[str, Any] = {"agent": agent}',
		"        if environment_id is not None:",
		'            session_body["environment_id"] = environment_id',
		'        session = self.request("sessions.create", body=session_body)',
		'        session_id = session["id"]',
		"        self.request(",
		'            "sessions.events.send",',
		'            path_params={"session_id": session_id},',
		'            body={"events": [{"type": "user.message", "content": [{"type": "text", "text": prompt}]}]},',
		"        )",
		'        return {"session": session, "tools_registered": sorted((tools or {}).keys())}',
		"",
	]

	for (const [group, ops] of [...grouped.entries()].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
		lines.push(`    # ${group} operations (${ops.length})`)
		for (const op of ops) {
			const methodName = toSnake(op.operationId.replaceAll(".", "_"))
			lines.push(
				`    def ${methodName}(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:`,
				`        return self.request(${pyString(op.operationId)}, path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)`,
			)
		}
		lines.push("")
	}
	return lines.join("\n")
}

export const generatePythonSdkFiles = (forge: Forge): ReadonlyArray<GeneratedFile> => {
	const catalog = buildSurfaceCatalog(forge)
	return [
		{
			path: "__init__.py",
			content: [
				'"""Checkfu Python SDK."""',
				"",
				"from .client import Checkfu, CheckfuError",
				"from .routes import ROUTES, RouteSpec",
				"",
				'__all__ = ["Checkfu", "CheckfuError", "ROUTES", "RouteSpec"]',
				"",
			].join("\n"),
		},
		{
			path: "routes.py",
			content: renderRoutesPy(catalog.operations),
		},
		{
			path: "client.py",
			content: renderClientPy(catalog.operations),
		},
	]
}
