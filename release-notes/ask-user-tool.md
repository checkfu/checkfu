# Agents can ask a person a question with options

The `ask_user` built-in tool, turned on with `{name: "ask_user", enabled: true}` in an agent's `agent_toolset`, asks a question with options, multi-select and free text. The turn pauses with `requires_action` like a custom tool call. A `user.answer` event `{question_id, selection, text?}` answers it: an option that is not offered, a second option on a single-choice question, or text the question does not take is refused with 400, and an answer to a question that is not open is refused with 409. The model reads `{selection, text?}` as the call's result.

Config changes: none
