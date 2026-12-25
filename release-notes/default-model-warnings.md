# The Agent page says when the default model it follows cannot run

For an Agent on `workspace-default` or `workspace-fast`, the Agent page says when that model's saved credential was revoked or its provider has none, as the Models page does.

On the Models page, leaving with an unsaved default model asks first. "Saved." no longer stands beside a warning about the same model, and the hint on credentials names the default models too. The API's refusal to clear a default model names the Agent that runs on it as well as its ID.

The Models page says of a default model that is not in the model list that it can still run. Once a default model is saved, leaving the page asks nothing.

Config changes: none
