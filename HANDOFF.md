# Handoff

Implemented “Open in Integrated Terminal” in the file explorer context menu and passed the workspace ID and relative directory path through every tree level. Viewers do not see the action, and the callback retains the existing viewer role check. The IDE resolves the selected workspace root, rejects control characters, safely quotes POSIX single-quoted paths, creates a named terminal and reuses the existing desktop and mobile terminal focus behavior. Terminal session reconciliation now runs once for each workspace ID.

`useTerminals.ts` remains unchanged: its existing `addTerminal(name, initial)` is used to create the folder terminal and select it. `addTerminal` sets the new id as `activeId`; `TerminalPanel` renders the active terminal and focuses its terminal ref, so the existing terminal view gives the new terminal focus.

Test status: not run, per request (no build, lint, or automated tests). Dependencies were not changed. No commit or push was made.

Git status now receives untrimmed output from the existing Git runner so the leading porcelain status column is preserved; other `run()` calls retain their trimming behavior. The API contract and status parser are unchanged. No build, lint, automated tests, commit, or push was run.
