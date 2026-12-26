"""Checked with `mypy --strict`, never run. An ignore that is no longer needed fails the check."""

import asyncio
from contextlib import aclosing, closing
from typing import assert_type

from checkfu import APIError, AsyncCheckfu, Checkfu, LocalToolsResult, verify_webhook


def sync() -> None:
    with Checkfu(timeout=30, max_retries=0) as client:
        agent = client.agents.create(body={"name": "Reviewer", "model": "m"}, idempotency_key="k")
        session = client.sessions.create(body={"agent": agent["id"]})
        with closing(client.sessions.events.stream(session["id"], params={"after": 1})) as events:
            print([event["type"] for event in events])
        print([item["id"] for item in client.pages(client.sessions.events.list, session["id"])])
        assert_type(client.files.download("file_1"), bytes)
        client.files.upload(bytearray(b"a"), filename="a.txt")
        with open("a.txt", "rb") as file:
            client.files.upload(file, filename="a.txt")
        result = client.run_with_local_tools("sess_1", "Add 1 and 2.", {"add": lambda value: value["a"] + value["b"]})
        assert_type(result, LocalToolsResult)
        print(result.text, [run.output for run in result.tool_runs])
        try:
            client.sessions.retrieve("sess_1")
        except APIError as error:
            assert_type(error.status, int)
            assert_type(error.code, str | None)
            assert_type(error.message, str | None)
        client.agents.crate(body={})  # type: ignore[attr-defined]
        client.agents.retrieve()  # type: ignore[call-arg]
        client.agents.list(body={})  # type: ignore[call-arg]
        client.api_keys.create(body={}, idempotency_key="k")  # type: ignore[call-arg]
    print(verify_webhook(b"{}", {}, "whsec_AA==")["id"])


async def key() -> str:
    return "ck_1"


async def main() -> None:
    Checkfu(api_key=lambda: "ck_1").close()
    async with AsyncCheckfu(api_key=key) as client:
        first, second = await asyncio.gather(
            asyncio.create_task(client.agents.retrieve("agent_1")), client.agents.list(params={"limit": 1})
        )
        print(first["id"], second["data"])
        assert_type(await client.sessions.workspace.download("sess_1", params={"path": "/a"}), bytes)
        assert_type(await client.run_with_local_tools("sess_1", "Hello.", {}), LocalToolsResult)
        async with aclosing(client.sessions.events.stream("sess_1", max_reconnect_attempts=0)) as events:
            async for event in events:
                print(event["type"])
        print([item["id"] async for item in client.pages(client.agents.list)])
