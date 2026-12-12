# Handoff

Implemented “Open in Integrated Terminal” in the file explorer context menu and passed the workspace ID and relative directory path through every tree level. Viewers do not see the action, and the callback retains the existing viewer role check. The IDE resolves the selected workspace root, rejects control characters, safely quotes POSIX single-quoted paths, creates a named terminal and reuses the existing desktop and mobile terminal focus behavior. Terminal session reconciliation now runs once for each workspace ID.

`useTerminals.ts` remains unchanged: its existing `addTerminal(name, initial)` is used to create the folder terminal and select it. `addTerminal` sets the new id as `activeId`; `TerminalPanel` renders the active terminal and focuses its terminal ref, so the existing terminal view gives the new terminal focus.

Test status: not run, per request (no build, lint, or automated tests). Dependencies were not changed. No commit or push was made.

Git status now receives untrimmed output from the existing Git runner so the leading porcelain status column is preserved; other `run()` calls retain their trimming behavior. The API contract and status parser are unchanged. No build, lint, automated tests, commit, or push was run.

Git status now includes `ahead` and `behind` counts from the current branch's upstream; unavailable upstream counts are `null`. The Git panel shows Push/Pull counts or the appropriate sync state beside the current branch, including on mobile. Status refreshes after Commit, Fetch, Pull, Push, and branch checkout. Existing read-only restrictions remain in place. No build, lint, automated tests, commit, or push was run.

Auto Fetch is owned by IDE and runs once when WEDE initializes the active workspace and on every real workspace change, including switching back to a previously visited workspace. It uses workspace-scoped `authFetch`, checks current workspace Git status and remotes, and posts an empty body so Git selects the remote. It does not depend on Git-panel visibility; viewers are excluded. In-flight calls are deduplicated per workspace and stale results are ignored after a workspace switch. Successful Fetch refreshes the IDE Git status; errors use the existing Git toast presentation. GitPanel/GitPanels no longer own Auto Fetch. Manual Fetch and the unavailable sync label (“Sync status unavailable”) remain. No timers, endpoints, dependencies, automatic Pull or Push, build, lint, automated tests, commit, or push were added/run.
