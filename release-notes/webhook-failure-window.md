# A quiet period no longer counts as webhook failure

A Webhook is turned off after 24 hours in which every attempt fails. More than 6 hours without a failed attempt now starts that count again, so a Webhook with few events is not turned off by one failed attempt days after an earlier failure, and that event gets its retries.

A receiver that never answers and gets events many hours apart stays active: each event is tried six times and then listed as `failed`.

Config changes: none.
