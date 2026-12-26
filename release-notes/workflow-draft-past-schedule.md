# Publishing a draft refuses a one-time schedule that has passed

Publishing a draft that sets a one-time schedule in the past returns 400 with `automation_schedule_unusable`, as creating or editing an Automation does. This covers a restored version and a draft saved before its time passed. The message names the time and asks for a later one or `schedule: null`. A draft that keeps the schedule the Automation already has still publishes.

Breaking: publishing an Automation draft that sets a one-time schedule in the past answers 400, where it answered 200. Save a later time or `schedule: null` in the draft first.

Config changes: none.
