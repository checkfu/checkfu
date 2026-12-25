# Models show the day they retire

`GET /v1/models` and `GET /v1/models/{model_id}` give a model's `retires_on` and `replaced_by` as soon as its provider publishes the day, and the model stays usable until that day has ended in every time zone. After it the model is refused with `model_retired`, and it is listed only with `include_unusable=true`. Checkfu now also knows the models that Anthropic and OpenAI stopped serving this year, so an Agent or session that names one is told which model to use instead. A model of the same name from another provider, a gateway or a cloud is not affected.

Config changes: none
