"""Checkfu Python SDK generated from OpenAPI via @cloudflare/forge."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

from .routes import ROUTES

DEFAULT_BASE_URL = "https://api.checkfu.com"


class CheckfuError(Exception):
    def __init__(self, status: int, message: str, payload: Any = None) -> None:
        super().__init__(f'HTTP {status}: {message}')
        self.status = status
        self.payload = payload


class Checkfu:
    """Zero-dependency Python client for the Checkfu API."""

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = 60.0,
    ) -> None:
        self.api_key = api_key or os.environ.get("CHECKFU_API_KEY", "")
        self.base_url = (base_url or os.environ.get("CHECKFU_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.timeout = timeout

    def request(
        self,
        operation_id: str,
        *,
        path_params: dict[str, str] | None = None,
        query: dict[str, Any] | None = None,
        body: Any = None,
        idempotency_key: str | None = None,
    ) -> Any:
        spec = ROUTES[operation_id]
        path = spec.path
        for key, value in (path_params or {}).items():
            path = path.replace("{" + key + "}", urllib.parse.quote(str(value), safe=""))
        url = self.base_url + path
        if query:
            encoded = urllib.parse.urlencode([(k, v) for k, v in query.items() if v is not None])
            if encoded:
                url = f"{url}?{encoded}"
        headers = {
            "Accept": "application/json",
            "User-Agent": "checkfu-python/0.1.0",
        }
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        data: bytes | None = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers=headers, method=spec.method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read()
                if not raw:
                    return None
                return json.loads(raw.decode("utf-8"))
        except urllib.error.HTTPError as err:
            raw = err.read()
            try:
                payload = json.loads(raw.decode("utf-8")) if raw else None
            except Exception:
                payload = raw.decode("utf-8", errors="replace")
            raise CheckfuError(err.code, str(err.reason), payload) from err

    def run(
        self,
        prompt: str,
        *,
        agent: str,
        environment_id: str | None = None,
        tools: dict[str, Callable[[Any], Any]] | None = None,
    ) -> dict[str, Any]:
        """Create a session (using default environment if omitted) and send a user prompt."""
        session_body: dict[str, Any] = {"agent": agent}
        if environment_id is not None:
            session_body["environment_id"] = environment_id
        session = self.request("sessions.create", body=session_body)
        session_id = session["id"]
        self.request(
            "sessions.events.send",
            path_params={"session_id": session_id},
            body={"events": [{"type": "user.message", "content": [{"type": "text", "text": prompt}]}]},
        )
        return {"session": session, "tools_registered": sorted((tools or {}).keys())}

    # agents operations (6)
    def agents_archive(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("agents.archive", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def agents_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("agents.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def agents_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("agents.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def agents_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("agents.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def agents_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("agents.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def agents_versions_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("agents.versions.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # api_keys operations (4)
    def api_keys_archive(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("apiKeys.archive", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def api_keys_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("apiKeys.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def api_keys_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("apiKeys.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def api_keys_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("apiKeys.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # artifacts operations (18)
    def artifacts_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_inspect_skill(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.inspectSkill", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_publish(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.publish", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_unpublish(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.unpublish", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_data_add(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.data.add", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_data_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.data.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_data_describe(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.data.describe", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_data_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.data.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_data_put(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.data.put", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_data_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.data.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_versions_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.versions.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_versions_file(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.versions.file", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_versions_link(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.versions.link", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_versions_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.versions.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def artifacts_versions_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("artifacts.versions.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # audit operations (3)
    def audit_export(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("audit.export", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def audit_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("audit.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def audit_verify(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("audit.verify", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # automation_runs operations (12)
    def automation_runs_cancel(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.cancel", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_delete_delivery(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.deleteDelivery", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_delivery(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.delivery", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_label_decision(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.labelDecision", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_recover(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.recover", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_rerun(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.rerun", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_resolve_approval(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.resolveApproval", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_resume(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.resume", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_signal_token(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.signalToken", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automation_runs_step_output(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automationRuns.stepOutput", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # automations operations (25)
    def automations_archive(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.archive", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_calibration(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.calibration", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_clear_decision_labels(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.clearDecisionLabels", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_discard_draft(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.discardDraft", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_pause(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.pause", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_publish_draft(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.publishDraft", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_reset_state(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.resetState", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_restore_draft(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.restoreDraft", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_retrieve_draft(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.retrieveDraft", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_retrieve_sample(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.retrieveSample", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_retrieve_state(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.retrieveState", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_retrieve_version(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.retrieveVersion", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_run(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.run", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_run_with_input(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.runWithInput", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_save_draft(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.saveDraft", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_test(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.test", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_test_tools(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.testTools", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_unpause(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.unpause", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_update_sample(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.updateSample", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_runs_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.runs.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def automations_runs_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("automations.runs.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # budgets operations (7)
    def budgets_archive(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("budgets.archive", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def budgets_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("budgets.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def budgets_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("budgets.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def budgets_pause(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("budgets.pause", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def budgets_resume(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("budgets.resume", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def budgets_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("budgets.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def budgets_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("budgets.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # environments operations (9)
    def environments_archive(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("environments.archive", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def environments_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("environments.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def environments_create_runner_key(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("environments.createRunnerKey", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def environments_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("environments.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def environments_delete_runner_key(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("environments.deleteRunnerKey", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def environments_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("environments.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def environments_list_runners(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("environments.listRunners", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def environments_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("environments.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def environments_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("environments.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # erasure_jobs operations (4)
    def erasure_jobs_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("erasureJobs.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def erasure_jobs_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("erasureJobs.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def erasure_jobs_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("erasureJobs.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def erasure_jobs_retry(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("erasureJobs.retry", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # files operations (3)
    def files_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("files.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def files_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("files.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def files_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("files.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # inbound_bindings operations (15)
    def inbound_bindings_confirm(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.confirm", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_create_mcp_event_subscription(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.createMcpEventSubscription", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_discover_mcp_events(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.discoverMcpEvents", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_list_mcp_event_profiles(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.listMcpEventProfiles", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_list_mcp_event_subscriptions(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.listMcpEventSubscriptions", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_register_subscription(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.registerSubscription", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_retrieve_mcp_event_subscription(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.retrieveMcpEventSubscription", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_revoke(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.revoke", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_revoke_mcp_event_subscription(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.revokeMcpEventSubscription", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_set_signing_secret(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.setSigningSecret", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_setup(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.setup", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_bindings_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundBindings.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # inbound_channels operations (3)
    def inbound_channels_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundChannels.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_channels_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundChannels.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def inbound_channels_revoke(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("inboundChannels.revoke", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # memory_stores operations (11)
    def memory_stores_archive(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.archive", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def memory_stores_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def memory_stores_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def memory_stores_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def memory_stores_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def memory_stores_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def memory_stores_memories_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.memories.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def memory_stores_memories_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.memories.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def memory_stores_memories_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.memories.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def memory_stores_memories_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.memories.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def memory_stores_memories_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("memoryStores.memories.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # models operations (2)
    def models_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("models.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def models_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("models.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # provider_credentials operations (5)
    def provider_credentials_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("providerCredentials.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def provider_credentials_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("providerCredentials.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def provider_credentials_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("providerCredentials.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def provider_credentials_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("providerCredentials.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def provider_credentials_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("providerCredentials.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # sessions operations (22)
    def sessions_archive(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.archive", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_create_run(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.createRun", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_create_token(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.createToken", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_fork(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.fork", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_select_runtime(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.selectRuntime", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_events_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.events.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_events_send(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.events.send", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_events_stream(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.events.stream", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_outputs_history(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.outputs.history", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_outputs_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.outputs.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_resources_add(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.resources.add", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_resources_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.resources.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_resources_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.resources.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_resources_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.resources.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_resources_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.resources.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_usage_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.usage.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def sessions_usage_requests_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("sessions.usage.requests.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # usage operations (2)
    def usage_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("usage.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def usage_series(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("usage.series", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # vaults operations (12)
    def vaults_archive(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.archive", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_credentials_archive(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.credentials.archive", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_credentials_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.credentials.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_credentials_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.credentials.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_credentials_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.credentials.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_credentials_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.credentials.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def vaults_credentials_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("vaults.credentials.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # webhooks operations (12)
    def webhooks_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_pause(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.pause", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_resume(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.resume", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_rotate_secret(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.rotateSecret", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_test(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.test", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_deliveries_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.deliveries.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_deliveries_redeliver(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.deliveries.redeliver", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def webhooks_deliveries_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("webhooks.deliveries.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)

    # workspaces operations (7)
    def workspaces_archive(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("workspaces.archive", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def workspaces_create(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("workspaces.create", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def workspaces_delete(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("workspaces.delete", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def workspaces_list(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("workspaces.list", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def workspaces_restore(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("workspaces.restore", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def workspaces_retrieve(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("workspaces.retrieve", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
    def workspaces_update(self, *, path_params: dict[str, str] | None = None, query: dict[str, Any] | None = None, body: Any = None, idempotency_key: str | None = None) -> Any:
        return self.request("workspaces.update", path_params=path_params, query=query, body=body, idempotency_key=idempotency_key)
