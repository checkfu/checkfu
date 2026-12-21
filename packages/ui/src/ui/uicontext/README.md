# Dashboard frame

The dashboard uses the components in this package for its frame, page headers, controls and tables.
The design reference is the interface kit at 37b35b7e161729773466022b889905921be1a201
(AppFrame, AppShell and semantic tokens) with the open row and panel treatment from the
reference at 1514bf729443dcd2664e7364d5f6053961675632.

The dashboard supplies its own page finder, workspace switcher, account controls and phone menu
as slots. The frame owns their layout. Import frame.css with the initial stylesheet so the HTML
shown before sign-in resolves and the live panel occupy the same space.
