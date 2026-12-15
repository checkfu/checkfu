# Add a Slack channel first and make its app after

`checkfu channels add slack` no longer asks for a token up front. It creates the channel, prints a link that makes the Slack app with the channel's address already in it, then asks for the app's bot token and signing secret once you have installed it, and waits for the first message. Without a terminal it stops after the link and prints the `checkfu channels finish <channel_id> --token-env NAME --signing-secret-env NAME` command that finishes the channel. `--manifest-out FILE` writes the app manifest. Running `channels add slack` again for the same agent picks up the channel that waits for its app. Passing `--token-env` with `--signing-secret-env` still connects an app that already exists.

In the dashboard, Add channel for Slack is one "Create Slack app" button. The channel's page then links to the app's creation in Slack, copies its manifest, says until when the channel waits, and takes the bot token and signing secret to finish it. "I already have an app" opens the form that takes them up front.

Config changes: none
