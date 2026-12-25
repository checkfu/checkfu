# Free an Agent or Environment that only an unsaved Automation holds

An archive of an Agent or Environment, or a delete of an Environment, that is refused because an Automation uses it now asks that Automation first. If its create was interrupted and nothing was saved, the Automation gives the Agent or Environment back and the request goes through. If a create is still in progress, or the Automation does not answer within two seconds, the answer stays `409`.

Config changes: none.
