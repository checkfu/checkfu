# Models show the day they retire

`GET /v1/models` and `GET /v1/models/{model_id}` give a model's `retires_on` and `replaced_by` as soon as its provider publishes the day, and the model stays usable until that day has ended in every time zone. After it the model is refused with `model_retired`, and it is listed only with `include_unusable=true`. Checkfu now also knows the models that Anthropic and OpenAI stopped serving this year, so an Agent or session that names one is told which model to use instead. A model of the same name from a custom provider or a cloud is not affected.

On Cloudflare AI Gateway and OpenRouter the vendor's day counts only for a model that the router's own list does not have, such as `cloudflare-ai-gateway/o3`, `cloudflare-ai-gateway/gpt-4o-2024-05-13` or `openrouter/openai/o3`. This covers OpenAI's models on both and Anthropic's on the gateway. A new Agent or Workspace default that names one is refused with `model_retired` and the model to use instead, and `GET /v1/models/{model_id}` shows it with `usable: false`. Sessions, saved Agents and Workspace defaults that already name one keep it, and it goes on for as long as the router answers for the model.

A model that leaves its provider's list keeps the limits, efforts and price the list last gave it, so a session on it runs as before and a spend limit still counts it.

Config changes: none
