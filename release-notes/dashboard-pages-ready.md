# The dashboard's pages are ready before you open them, and a lost session sends you to sign-in

Opening a screen for the first time showed one line, "Loading…", while its code arrived. The dashboard now fetches the code of every screen in the sidebar when the browser is idle after the page is drawn, and of a screen as soon as the pointer comes to its link, and shows the shape of a page (a title, a line, five rows) in its place for the moment that is left. A request that a page makes to the dashboard's own API and that is refused as not signed in now checks the session and returns to sign-in when it is gone, for every page, not only those that handled it themselves.

Config changes: none
