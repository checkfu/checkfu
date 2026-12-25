# The dashboard offers only platform events that start a run

The event list in an Automation's trigger settings leaves out `artifact.published` and `artifact.unpublished`: an artifact is not published or unpublished, so neither ever starts a run. The API still accepts both in `platform_triggers`, so saved Automations and existing files keep working. `AUTOMATION_PLATFORM_EVENTS` in the SDK lists the events that start a run. To run when an artifact's content changes, use `artifact.created` and `artifact.version_added`.

Config changes: none.
