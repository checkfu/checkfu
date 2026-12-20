# Ask the decision model with POST /v1/decisions

`POST /v1/decisions` answers up to 20 yes/no, choose or score questions with the decision model a decide node uses, without a session or an automation. Each answer has the decide node's `answer`, `probability` and `probabilities`. Each question counts as a model request in the workspace's usage and is held to its blocking budgets: a spent budget answers `429`. A model or credential that cannot answer is refused with `decision_model_unavailable`, as it is for a decide node. The SDK has `decisions.create`, the CLI has `checkfu decisions create`, and MCP has `decisions_createDecisions`.

Config changes: none.
