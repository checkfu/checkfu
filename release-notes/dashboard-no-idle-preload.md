# The dashboard no longer fetches every screen in the background

The dashboard fetched the code of every sidebar screen while the browser was idle, after sign-in. It now fetches a screen's code only when the pointer comes to its sidebar link, which is what saves the wait on a first visit. The background fetching made requests no one asked for, and the sign-in recovery journeys, which block and drop requests, ran into them.

Config changes: none
