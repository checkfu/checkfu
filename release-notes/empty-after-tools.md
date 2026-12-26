# Keep the answer when the model stops empty after using tools

When a model gives an answer alongside tool calls and then stops without saying anything else, the Session keeps that text if every call succeeded. Checkfu does not repeat the tools or ask the model again.

Config changes: none.
