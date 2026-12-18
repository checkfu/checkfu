# The dashboard's sidebar no longer jumps when you move between pages

Every move to another page checked the session again, and until the answer came back the dashboard drew its sidebar without Find and the workspace switcher (the links moved up by 40 px) and showed "Checking session…" in place of the page. The session is now checked once after sign-in, and again after an edit finishes, not at every page. The sidebar, Find and the switcher stay where they are while a page loads, and the switcher's place is held until it has loaded. A page still shows its own loading line while its list loads.

Config changes: none
