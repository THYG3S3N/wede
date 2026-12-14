# Handoff

## Current functionality

FileExplorer renders workspace-scoped file trees with lazy directory loading, expansion, multi-selection, context actions, uploads/downloads, and inline create/rename. Create actions carry an explicit destination. Folder menus target that folder; workspace actions target the active workspace root, falling back to the first workspace. Empty tree or scroll-area clicks clear the selection. Ctrl/Cmd+V pastes into the selected directory or workspace root; folder and workspace context menus paste into their respective destinations. Cut, Copy, move, and drag-and-drop preserve workspace/path validation and update selection, clipboard paths, and open editor tabs after successful moves.

The explorer uses the existing workspace-scoped API and refresh flow. Tree refreshes are sequence-guarded, reload the root and expanded directories, preserve valid expansion and selection, and remap paths after moves. Existing collision checks and backend path/security validation remain in place.

The IDE includes workspace-aware Git status/actions, editor tabs with external-change conflict handling, integrated terminals, and LSP/DAP connections. Terminal selections have a small contextual Copy button that preserves the selection, reports copy success or failure, and cleans up its selection listener and feedback timers when unmounted. Workspace switching keeps per-workspace terminal state and scoped API access.

## Decisions

No new endpoints, dependencies, or files were introduced for the explorer or terminal copy changes. Existing ContextMenu, InlineInput, scoped fetch, mutation checks, refresh, and drag payload validation are reused. Drag-and-drop is restricted to the source workspace and validated against current tree paths and destinations. Terminal copying uses xterm's selection APIs and `navigator.clipboard.writeText`; Ctrl+C remains handled by xterm for interrupting terminal processes.

## Test status

No build, lint, tests, commit, or push were run, as requested.
