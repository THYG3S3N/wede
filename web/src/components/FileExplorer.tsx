import { useState, useEffect, useCallback, useRef, useMemo, type ComponentType, type DragEvent, type FormEvent, type MouseEvent } from 'react'
import {
  ChevronRight, ChevronDown, File, Folder, FolderOpen,
  FilePlus, FolderPlus, RefreshCw, Copy, Clipboard, Trash2, Pencil, FolderPlus as AddRoot, X as XIcon, TerminalSquare,
  Upload, Download,
} from 'lucide-react'
import { makeWsFetch } from '../lib/wsScope'
import { fileKey } from '../lib/fileKey'
import type { AuthFetch, WorkspaceSummary, FileEntry, PresenceMember, ExplorerActions } from '../types'

interface TreeEntry {
  path: string
  name: string
  isDir: boolean
}

type GitStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed'
type GitMap = Record<string, GitStatus>

interface ClipboardEntry {
  path: string
  op: 'copy' | 'cut'
  isDir: boolean
}

interface DragEntry {
  workspaceId: string
  path: string
}

interface ContextMenuItem {
  label?: string
  icon?: ComponentType<{ className?: string }>
  action?: () => void
  separator?: boolean
}

async function ensureMutationOk(response: Response): Promise<void> {
  if (response.ok) return
  let message = `Request failed (${response.status})`
  try {
    const data: { error?: string } = await response.json()
    if (data.error) message = data.error
  } catch { /* use the HTTP status when the server does not return JSON */ }
  throw new Error(message)
}

function findTreeEntry(files: TreeEntry[], childrenByPath: Record<string, TreeEntry[]>, path: string): TreeEntry | null {
  if (!path) return null
  const search = (entries: TreeEntry[]): TreeEntry | null => {
    for (const entry of entries) {
      if (entry.path === path) return entry
      const child = search(childrenByPath[entry.path] || [])
      if (child) return child
    }
    return null
  }
  return search(files)
}

/* ── File type icon colours (VS Code style) ── */
const EXT_ICON: Record<string, { color: string; label: string }> = {
  js:         { color: '#f7df1e', label: 'JS' },
  jsx:        { color: '#61dafb', label: 'JSX' },
  ts:         { color: '#3178c6', label: 'TS' },
  tsx:        { color: '#3178c6', label: 'TSX' },
  go:         { color: '#00add8', label: 'GO' },
  py:         { color: '#3776ab', label: 'PY' },
  rs:         { color: '#dea584', label: 'RS' },
  rb:         { color: '#cc342d', label: 'RB' },
  java:       { color: '#ed8b00', label: 'JA' },
  php:        { color: '#777bb4', label: 'PHP' },
  c:          { color: '#a8b9cc', label: 'C' },
  cpp:        { color: '#00599c', label: 'C++' },
  h:          { color: '#a8b9cc', label: 'H' },
  html:       { color: '#e34f26', label: '<>' },
  htm:        { color: '#e34f26', label: '<>' },
  css:        { color: '#1572b6', label: '#' },
  scss:       { color: '#cf649a', label: 'SC' },
  json:       { color: '#f7df1e', label: '{}' },
  xml:        { color: '#e37933', label: 'XML' },
  md:         { color: '#519aba', label: 'MD' },
  txt:        { color: '#8b91ab', label: 'TXT' },
  svg:        { color: '#f7a41d', label: 'SVG' },
  yml:        { color: '#cb171e', label: 'YML' },
  yaml:       { color: '#cb171e', label: 'YML' },
  toml:       { color: '#9c4121', label: 'TM' },
  sql:        { color: '#e38c00', label: 'SQL' },
  sh:         { color: '#4eaa25', label: 'SH' },
  bash:       { color: '#4eaa25', label: 'SH' },
  mod:        { color: '#00add8', label: 'MOD' },
  sum:        { color: '#00add8', label: 'SUM' },
  lock:       { color: '#8b91ab', label: 'LK' },
  env:        { color: '#ecd53f', label: 'ENV' },
  gitignore:  { color: '#f05032', label: 'GI' },
}

function FileIcon({ name }: { name: string }) {
  const ext = name.includes('.') ? (name.split('.').pop() || '').toLowerCase() : name.toLowerCase()
  const info = EXT_ICON[ext]
  if (info) {
    return (
      <span
        className="w-[18px] h-[18px] flex items-center justify-center rounded-[3px] text-[7px] font-bold shrink-0 leading-none select-none"
        style={{ backgroundColor: info.color + '22', color: info.color }}
      >
        {info.label}
      </span>
    )
  }
  return <File className="w-[14px] h-[14px] shrink-0 text-text-muted" />
}

/* ── Git status styling ── */
const GIT_COLOR: Record<GitStatus, string> = {
  modified:  'text-yellow',
  added:     'text-green',
  deleted:   'text-red line-through',
  untracked: 'text-green',
  renamed:   'text-accent',
}

const GIT_BADGE: Record<GitStatus, { label: string; cls: string }> = {
  modified:  { label: 'M', cls: 'text-yellow' },
  added:     { label: 'A', cls: 'text-green' },
  deleted:   { label: 'D', cls: 'text-red' },
  untracked: { label: 'U', cls: 'text-green' },
  renamed:   { label: 'R', cls: 'text-accent' },
}

interface ContextMenuProps {
  x: number
  y: number
  items: ContextMenuItem[]
  onClose: () => void
}

/* ── Context menu ── */
function ContextMenu({ x, y, items, onClose }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handler = (e: globalThis.MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose() }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [onClose])

  const clamped = { left: Math.min(x, window.innerWidth - 180), top: Math.min(y, window.innerHeight - 200) }

  return (
    <div ref={ref} className="fixed z-50 animate-fade-in" style={clamped}>
      <div className="bg-bg-elevated border border-border rounded-lg shadow-xl shadow-shadow-lg py-1.5 min-w-[160px]">
        {items.map((item, i) => item.separator ? (
          <div key={i} className="border-t border-border/60 my-1" />
        ) : (
          <button key={i} onClick={() => { item.action?.(); onClose() }}
            className="w-full flex items-center gap-2.5 px-3 py-1.5 text-[12px] text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors text-left">
            {item.icon && <item.icon className="w-3.5 h-3.5 text-text-muted shrink-0" />}
            <span>{item.label}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

interface InlineInputProps {
  placeholder: string
  value: string
  onChange: (v: string) => void
  onSubmit: (e: FormEvent<HTMLFormElement>) => void
  onBlur: () => void
}

/* ── Inline input for new file / rename ── */
function InlineInput({ placeholder, value, onChange, onSubmit, onBlur }: InlineInputProps) {
  return (
    <form onSubmit={onSubmit} className="px-2 py-1.5 border-b border-border bg-bg-primary">
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full bg-bg-input border border-accent/50 rounded-md px-2.5 py-1 text-[12px] text-text-primary focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/20 transition-colors"
        autoFocus
        onBlur={onBlur}
      />
    </form>
  )
}

interface TreeNodeProps {
  entry: TreeEntry
  depth: number
  rootId: string
  onSelect: (entry: TreeEntry, opts?: { preview?: boolean }) => void
  onToggle: (path: string) => void
  expanded: Set<string>
  childrenByPath: Record<string, TreeEntry[]>
  onLoadChildren: (path: string) => void
  selectedPath?: string | null
  gitMap: GitMap
  presenceMap: Record<string, PresenceMember[]>
  clipboard: ClipboardEntry | null
  setClipboard: (c: ClipboardEntry | null) => void
  onPaste: (dir: string) => void
  onDelete: (path: string) => void
  onRename: (path: string) => void
  onFocusDir: (path: string) => void
  onFocusEntry: (path: string) => void
  focusedDir: string
  onOpenTerminal?: (wsId: string, path: string) => void
  onDropPath: (event: DragEvent, targetDir: string) => void
  onUpload: (targetDir: string) => void
  onDownload: (path: string) => void
}

/* ── Tree node ── */
function TreeNode({
  entry, depth, rootId, onSelect, onToggle, expanded, childrenByPath, onLoadChildren,
  selectedPath, gitMap, presenceMap, clipboard, setClipboard,
  onPaste, onDelete, onRename, onFocusDir, onFocusEntry, focusedDir, onOpenTerminal, onDropPath, onUpload, onDownload,
}: TreeNodeProps) {
  const [ctx, setCtx] = useState<{ x: number; y: number } | null>(null)
  const isOpen     = expanded.has(entry.path)
  const isSelected = entry.isDir
    ? focusedDir === entry.path
    : selectedPath === fileKey(rootId, entry.path)
  const gitStatus  = gitMap?.[entry.path]
  const viewers    = presenceMap?.[entry.path]
  const nameColor  = gitStatus ? GIT_COLOR[gitStatus] : 'text-text-primary'
  const badge      = gitStatus ? GIT_BADGE[gitStatus] : null

  const children = childrenByPath[entry.path]
  useEffect(() => {
    if (isOpen && entry.isDir && !children) onLoadChildren(entry.path)
  }, [isOpen, entry.isDir, entry.path, children, onLoadChildren])

  const handleClick = () => {
    onFocusEntry(entry.path)
    if (entry.isDir) {
      onToggle(entry.path)
      onFocusDir(entry.path)
    } else {
      onFocusDir(entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '')
      onSelect(entry) // single click → preview tab
    }
  }

  // Double-click pins the file as a permanent (non-preview) tab, like VS Code.
  const handleDoubleClick = () => {
    if (!entry.isDir) onSelect(entry, { preview: false })
  }

  const contextItems = [
    ...(entry.isDir ? [] : [
      { label: 'Open', icon: File, action: () => onSelect(entry) },
      { label: 'Download', icon: Download, action: () => onDownload(entry.path) },
    ]),
    // Copy available for both files and directories (directories use recursive backend copy).
    { label: 'Cut', icon: Clipboard, action: () => setClipboard({ path: entry.path, op: 'cut', isDir: entry.isDir }) },
    { label: 'Copy', icon: Copy, action: () => setClipboard({ path: entry.path, op: 'copy', isDir: entry.isDir }) },
    ...(entry.isDir ? [
      { label: 'Paste', icon: Clipboard, action: () => onPaste(entry.path) },
      { label: 'Upload', icon: Upload, action: () => onUpload(entry.path) },
    ] : []),
    ...(entry.isDir && onOpenTerminal ? [{ label: 'Open in Integrated Terminal', icon: TerminalSquare, action: () => onOpenTerminal(rootId, entry.path) }] : []),
    { separator: true },
    { label: 'Rename', icon: Pencil, action: () => onRename(entry.path) },
    { label: 'Delete', icon: Trash2, action: () => onDelete(entry.path) },
  ]

  const indentPx = depth * 12 + 4

  return (
    <div>
      <div
        draggable
        onDragStart={(event) => {
          event.dataTransfer.setData('text/plain', JSON.stringify({ workspaceId: rootId, path: entry.path } satisfies DragEntry))
          event.dataTransfer.effectAllowed = 'move'
        }}
        onDragOver={(event) => { if (entry.isDir) { event.preventDefault(); event.dataTransfer.dropEffect = 'move' } }}
        onDrop={(event) => { if (entry.isDir) { event.preventDefault(); event.stopPropagation(); onDropPath(event, entry.path) } }}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onContextMenu={(e: MouseEvent<HTMLDivElement>) => { e.preventDefault(); setCtx({ x: e.clientX, y: e.clientY }) }}
        className={`relative flex items-center h-[26px] cursor-pointer text-[12px] transition-colors select-none group ${
          isSelected
            ? 'bg-accent/10 text-text-primary'
            : 'hover:bg-bg-hover/80'
        }`}
        style={{ paddingLeft: `${indentPx}px` }}
      >
        {/* Indent guide lines */}
        {depth > 0 && Array.from({ length: depth }).map((_, i) => (
          <span
            key={i}
            className="absolute top-0 bottom-0 border-l border-border-subtle/60 pointer-events-none"
            style={{ left: `${i * 12 + 10}px` }}
          />
        ))}

        {/* Arrow + folder icon */}
        {entry.isDir ? (
          <>
            <span className="w-4 h-4 flex items-center justify-center shrink-0">
              {isOpen
                ? <ChevronDown className="w-3 h-3 text-text-muted" />
                : <ChevronRight className="w-3 h-3 text-text-muted" />
              }
            </span>
            {isOpen
              ? <FolderOpen className="w-[14px] h-[14px] mr-1.5 shrink-0 text-yellow" />
              : <Folder    className="w-[14px] h-[14px] mr-1.5 shrink-0 text-yellow/70" />
            }
          </>
        ) : (
          <>
            <span className="w-4 shrink-0" />
            <span className="mr-1.5"><FileIcon name={entry.name} /></span>
          </>
        )}

        {/* Filename */}
        <span className={`truncate flex-1 leading-tight ${nameColor}`}>{entry.name}</span>

        {/* Presence dots — who is viewing this file */}
        {viewers && viewers.length > 0 && (
          <span
            className="flex items-center -space-x-1 mr-2 shrink-0"
            title={viewers.map((v) => v.username || 'anon').join(', ')}>
            {viewers.slice(0, 3).map((v) => (
              <span
                key={v.id}
                className="w-2 h-2 rounded-full ring-1 ring-bg-secondary"
                style={{ backgroundColor: v.color || '#888' }}
              />
            ))}
          </span>
        )}

        {/* Git badge */}
        {badge && (
          <span className={`text-[10px] font-bold mr-2.5 shrink-0 ${badge.cls}`}>{badge.label}</span>
        )}
      </div>

      {ctx && <ContextMenu x={ctx.x} y={ctx.y} items={contextItems} onClose={() => setCtx(null)} />}

      {entry.isDir && isOpen && Array.isArray(children) && children.length > 0 && (
        <div className="relative">
          {children.map((child) => (
            <TreeNode
              key={child.path} entry={child} depth={depth + 1} rootId={rootId}
              onSelect={onSelect} onToggle={onToggle} expanded={expanded}
              childrenByPath={childrenByPath} onLoadChildren={onLoadChildren} selectedPath={selectedPath}
              gitMap={gitMap} presenceMap={presenceMap} clipboard={clipboard} setClipboard={setClipboard}
              onPaste={onPaste} onDelete={onDelete} onRename={onRename}
              onFocusDir={onFocusDir}
              onFocusEntry={onFocusEntry}
              focusedDir={focusedDir}
              onOpenTerminal={onOpenTerminal}
              onDropPath={onDropPath}
              onUpload={onUpload}
              onDownload={onDownload}
            />
          ))}
        </div>
      )}
    </div>
  )
}

interface ConfirmDialogProps {
  message: string
  onConfirm: () => void
  onCancel: () => void
}

/* ── Confirmation dialog ── */
function ConfirmDialog({ message, onConfirm, onCancel }: ConfirmDialogProps) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-bg-elevated border border-border rounded-xl shadow-xl shadow-shadow-lg p-5 max-w-xs w-full mx-4">
        <p className="text-sm text-text-primary mb-4">{message}</p>
        <div className="flex gap-2 justify-end">
          <button
            onClick={onCancel}
            className="px-3 py-1.5 text-xs rounded-lg border border-border text-text-secondary hover:bg-bg-hover transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={onConfirm}
            className="px-3 py-1.5 text-xs rounded-lg bg-red/15 border border-red/30 text-red hover:bg-red/25 transition-colors font-medium"
          >
            Delete
          </button>
        </div>
      </div>
    </div>
  )
}

interface RootSectionProps {
  ws: WorkspaceSummary
  active: boolean
  authFetch: AuthFetch
  onFileSelect: (entry: FileEntry, opts?: { preview?: boolean }) => void
  selectedPath?: string | null
  roster?: PresenceMember[]
  register: (wsId: string, actions: ExplorerActions | null) => void
  collapsed: boolean
  onToggleCollapse: () => void
  onFocus: () => void
  onClose: () => void
  canClose: boolean
  showHeader: boolean
  onOpenTerminal?: (wsId: string, path: string) => void
  onDeletePath?: (wsId: string, path: string) => boolean
  onDeletedPath?: (wsId: string, path: string) => void
  onPathRenamed?: (wsId: string, oldPath: string, newPath: string) => void
}

/* ── One workspace root: a collapsible section with its own scoped file tree. ──
   `ws` is { id, name, root }. All file/git calls are rewritten to this root's
   /api/workspaces/<id>/... endpoints, so several roots coexist independently. */
function RootSection({ ws, active, authFetch, onFileSelect, selectedPath, roster, register, collapsed, onToggleCollapse, onFocus, onClose, canClose, showHeader, onOpenTerminal, onDeletePath, onDeletedPath, onPathRenamed }: RootSectionProps) {
  // wsFetch mirrors authFetch but pins every legacy /api/<service> path to THIS
  // workspace, so the tree, git status, and mutations act on this root alone.
  const wsFetch = useMemo(() => makeWsFetch(authFetch, ws.id), [authFetch, ws.id])

  const presenceMap = useMemo(() => {
    const m: Record<string, PresenceMember[]> = {}
    for (const mem of roster || []) {
      if (!mem.file) continue
      ;(m[mem.file] ||= []).push(mem)
    }
    return m
  }, [roster])

  const [files, _setFiles] = useState<TreeEntry[]>([])
  const setFiles = (v: unknown) => _setFiles(Array.isArray(v) ? v as TreeEntry[] : [])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [childrenByPath, setChildrenByPath] = useState<Record<string, TreeEntry[]>>({})
  const loadingDirs = useRef(new Set<string>())
  const [showNew, setShowNew] = useState<'file' | 'folder' | null>(null)
  const [newName, setNewName] = useState('')
  const [clipboard, setClipboard] = useState<ClipboardEntry | null>(null)
  const [gitMap, setGitMap] = useState<GitMap>({})
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameName, setRenameName] = useState('')
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [focusedDir, setFocusedDir] = useState('')
  const [focusedEntry, setFocusedEntry] = useState('')
  const [uploadStatus, setUploadStatus] = useState('')
  const [rootContext, setRootContext] = useState<{ x: number; y: number } | null>(null)
  const uploadInputRef = useRef<HTMLInputElement>(null)
  const uploadTargetRef = useRef('')
  const treeRef = useRef<HTMLDivElement>(null)
  const refreshRequest = useRef(0)

  const fetchDirectory = useCallback(async (path: string): Promise<TreeEntry[] | null> => {
    try {
      const res = await wsFetch(`/api/files?path=${encodeURIComponent(path)}`)
      const data: unknown = await res.json()
      return Array.isArray(data) ? data as TreeEntry[] : null
    } catch { return null }
  }, [wsFetch])

  const loadChildren = useCallback((path: string) => {
    if (loadingDirs.current.has(path)) return
    loadingDirs.current.add(path)
    void fetchDirectory(path).then((entries) => {
      if (entries) setChildrenByPath((current) => ({ ...current, [path]: entries }))
    }).finally(() => loadingDirs.current.delete(path))
  }, [fetchDirectory])

  const loadGitStatus = useCallback(async () => {
    try {
      const res = await wsFetch('/api/git/status')
      const data: { files?: { path: string; status: GitStatus }[] } = await res.json()
      const map: GitMap = {}
      for (const f of (data.files || [])) { map[f.path] = f.status }
      setGitMap(map)
    } catch { /* ignore */ }
  }, [wsFetch])

  const refreshTree = useCallback(async (renamed?: { oldPath: string; newPath: string }) => {
    const requestId = ++refreshRequest.current
    const remap = (path: string) => renamed && (path === renamed.oldPath || path.startsWith(`${renamed.oldPath}/`))
      ? `${renamed.newPath}${path.slice(renamed.oldPath.length)}`
      : path
    const mappedExpanded = new Set([...expanded].map(remap))
    const mappedChildren = renamed
      ? Object.fromEntries(Object.entries(childrenByPath).map(([path, entries]) => [remap(path), entries.map((entry) => ({
          ...entry,
          path: remap(entry.path),
          name: renamed && (entry.path === renamed.oldPath || entry.path.startsWith(`${renamed.oldPath}/`))
            ? remap(entry.path).split('/').pop() || entry.name
            : entry.name,
        }))]))
      : childrenByPath
    if (renamed) {
      setExpanded(mappedExpanded)
      setFocusedDir((current) => remap(current))
    }

    const rootEntries = await fetchDirectory('')
    if (requestId !== refreshRequest.current || !rootEntries) return
    setFiles(rootEntries)
    const nextChildren: Record<string, TreeEntry[]> = {}
    const validDirs = new Set<string>()
    const knownDirs = new Set<string>()
    for (const entry of rootEntries) if (entry.isDir) knownDirs.add(entry.path)
    const pending = [...mappedExpanded].sort((a, b) => a.split('/').length - b.split('/').length)
    for (const path of pending) {
      const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
      const siblings = parent ? nextChildren[parent] ?? mappedChildren[parent] : rootEntries
      if (!siblings?.some((entry) => entry.isDir && entry.path === path)) continue
      const entries = await fetchDirectory(path)
      if (requestId !== refreshRequest.current) return
      if (!entries) continue
      nextChildren[path] = entries
      validDirs.add(path)
      for (const entry of entries) if (entry.isDir) knownDirs.add(entry.path)
    }
    setChildrenByPath(nextChildren)
    setExpanded(new Set([...mappedExpanded].filter((path) => validDirs.has(path))))
    setFocusedDir((current) => !current || knownDirs.has(current) ? current : '')
    void loadGitStatus()
  }, [childrenByPath, expanded, fetchDirectory, loadGitStatus])

  useEffect(() => {
    setFiles([])
    setExpanded(new Set())
    setChildrenByPath({})
    void refreshTree()
    const interval = setInterval(loadGitStatus, 8000)
    return () => clearInterval(interval)
    // RootSection is keyed by workspace ID, so initialize once per workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.id])

  // Register per-section actions so the parent can route global new-file/refresh
  // triggers (command palette / SSE watcher) to the focused root.
  useEffect(() => {
    register(ws.id, {
      refresh: () => { void refreshTree() },
      newFile: () => { onFocus(); setShowNew('file') },
      newFolder: () => { onFocus(); setShowNew('folder') },
      resetDestination: () => setFocusedDir(''),
    })
    return () => register(ws.id, null)
  }, [register, ws.id, refreshTree, onFocus])

  const toggleExpand = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path); else next.add(path)
      return next
    })
  }

  // handleCreate/confirmAndDelete/submitRename previously had no try/catch,
  // unlike every read (loadRoot/loadGitStatus) and handlePaste in this file —
  // a 401 or network error while creating, deleting, or renaming a file would
  // reject silently: called as onSubmit={handleCreate} / onConfirm=
  // {confirmAndDelete} / onSubmit={submitRename} with nothing above them to
  // catch it, the inline input or confirm dialog would just close with no
  // indication the mutation never landed.
  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!newName.trim()) return
    const base = focusedDir ? `${focusedDir}/` : ''
    try {
      const res = await wsFetch('/api/files/create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: base + newName, isDir: showNew === 'folder' }),
      })
      await ensureMutationOk(res)
    } catch (error) {
      alert(`Failed to create ${showNew === 'folder' ? 'folder' : 'file'}: ${error instanceof Error ? error.message : 'check your connection and try again.'}`)
      return
    }
    setShowNew(null); setNewName(''); void refreshTree()
  }

  const handlePaste = async (targetDir: string) => {
    if (!clipboard) return
    const name = clipboard.path.split('/').pop()
    const dest = targetDir ? `${targetDir}/${name}` : name
    if (clipboard.op === 'cut' && (dest === clipboard.path || dest.startsWith(`${clipboard.path}/`))) {
      alert('Cannot move a file or folder into itself.')
      return
    }
    try {
      const res = clipboard.op === 'cut'
        ? await wsFetch('/api/files/rename', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ oldPath: clipboard.path, newPath: dest }),
          })
        : await wsFetch('/api/files/copy', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ src: clipboard.path, dst: dest }),
          })
      await ensureMutationOk(res)
      if (clipboard.op === 'cut') {
        onPathRenamed?.(ws.id, clipboard.path, dest)
        setFocusedDir((current) => current === clipboard.path || current.startsWith(`${clipboard.path}/`)
          ? `${dest}${current.slice(clipboard.path.length)}`
          : current)
        setClipboard(null)
        void refreshTree({ oldPath: clipboard.path, newPath: dest })
      } else void refreshTree()
    } catch (error) {
      alert(`Failed to ${clipboard.op === 'cut' ? 'move' : 'copy'}: ${error instanceof Error ? error.message : 'check your connection and try again.'}`)
    }
  }

  const chooseUploadTarget = (targetDir: string) => {
    uploadTargetRef.current = targetDir
    if (uploadInputRef.current) {
      uploadInputRef.current.value = ''
      uploadInputRef.current.click()
    }
  }

  const uploadSelectedFiles = async (selected: FileList | null) => {
    if (!selected?.length) return
    const filesToUpload = Array.from(selected)
    const targetDir = uploadTargetRef.current
    const maxFileSize = 100 * 1024 * 1024
    let uploaded = 0
    const errors: string[] = []
    for (let i = 0; i < filesToUpload.length; i++) {
      const file = filesToUpload[i]
      setUploadStatus(`Uploading ${i + 1}/${filesToUpload.length}: ${file.name}`)
      if (file.size > maxFileSize) {
        errors.push(`${file.name}: exceeds the 100 MiB limit`)
        continue
      }
      try {
        const form = new FormData()
        form.append('path', targetDir)
        form.append('file', file, file.name)
        const res = await wsFetch('/api/files/upload', { method: 'POST', body: form })
        await ensureMutationOk(res)
        uploaded++
      } catch (error) {
        errors.push(`${file.name}: ${error instanceof Error ? error.message : 'upload failed'}`)
      }
    }
    if (uploaded > 0) void refreshTree()
    setUploadStatus(errors.length
      ? `${uploaded} uploaded; ${errors.length} failed: ${errors.join(' | ')}`
      : `Uploaded ${uploaded} file${uploaded === 1 ? '' : 's'}`)
  }

  const downloadFile = async (path: string) => {
    try {
      const res = await wsFetch(`/api/files/download?path=${encodeURIComponent(path)}`)
      await ensureMutationOk(res)
      const blob = await res.blob()
      const objectUrl = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = objectUrl
      anchor.download = path.split('/').pop() || 'download'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
    } catch (error) {
      alert(`Failed to download: ${error instanceof Error ? error.message : 'check your connection and try again.'}`)
    }
  }

  const handleDropPath = (event: DragEvent, targetDir: string) => {
    let dragged: DragEntry
    try { dragged = JSON.parse(event.dataTransfer.getData('text/plain')) as DragEntry } catch { return }
    if (dragged.workspaceId !== ws.id) return
    const name = dragged.path.split('/').pop()
    const newPath = targetDir ? `${targetDir}/${name}` : name
    if (!name || dragged.path === newPath || newPath.startsWith(`${dragged.path}/`)) return
    void (async () => {
      try {
        const res = await wsFetch('/api/files/rename', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPath: dragged.path, newPath }),
        })
        await ensureMutationOk(res)
        onPathRenamed?.(ws.id, dragged.path, newPath)
        setFocusedDir((current) => current === dragged.path || current.startsWith(`${dragged.path}/`)
          ? `${newPath}${current.slice(dragged.path.length)}`
          : current)
        void refreshTree({ oldPath: dragged.path, newPath })
      } catch (error) {
        alert(`Failed to move: ${error instanceof Error ? error.message : 'check your connection and try again.'}`)
      }
    })()
  }

  const [deleteWarning, setDeleteWarning] = useState(false)
  const handleDelete = (path: string) => {
    setDeleteWarning(onDeletePath?.(ws.id, path) ?? false)
    setConfirmDelete(path)
  }

  const confirmAndDelete = async () => {
    if (!confirmDelete) return
    const path = confirmDelete
    setConfirmDelete(null)
    try {
      const res = await wsFetch(`/api/files/delete?path=${encodeURIComponent(path)}`, { method: 'DELETE' })
      await ensureMutationOk(res)
    } catch (error) {
      alert(`Failed to delete: ${error instanceof Error ? error.message : 'check your connection and try again.'}`)
      return
    }
    setFocusedDir((current) => current === path || current.startsWith(`${path}/`) ? '' : current)
    onDeletedPath?.(ws.id, path)
    void refreshTree()
  }

  const handleRename = (path: string) => {
    setRenaming(path)
    setRenameName(path.split('/').pop() || '')
  }

  const submitRename = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!renameName.trim() || !renaming) return
    const dir = renaming.includes('/') ? renaming.slice(0, renaming.lastIndexOf('/')) : ''
    const newPath = dir ? `${dir}/${renameName}` : renameName
    try {
      const res = await wsFetch('/api/files/rename', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldPath: renaming, newPath }),
      })
      await ensureMutationOk(res)
    } catch (error) {
      alert(`Failed to rename: ${error instanceof Error ? error.message : 'check your connection and try again.'}`)
      return
    }
    setFocusedDir((current) => current === renaming || current.startsWith(`${renaming}/`)
      ? `${newPath}${current.slice(renaming.length)}`
      : current)
    onPathRenamed?.(ws.id, renaming, newPath)
    setRenaming(null); setRenameName(''); void refreshTree({ oldPath: renaming, newPath })
  }

  useEffect(() => {
    const handler = (e: globalThis.KeyboardEvent) => {
      const target = e.target
      const editing = target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.getAttribute('role') === 'textbox')
      if ((e.metaKey || e.ctrlKey) && !editing && document.activeElement === treeRef.current) {
        const key = e.key.toLowerCase()
        if (key === 'x' || key === 'c') {
          const rel = focusedEntry
          const entry = findTreeEntry(files, childrenByPath, rel)
          if (!entry || !rel) return
          e.preventDefault()
          setClipboard({ path: rel, op: key === 'x' ? 'cut' : 'copy', isDir: entry.isDir })
          return
        }
        if (key !== 'v' || !clipboard) return
        e.preventDefault()
        void handlePaste(focusedDir)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [clipboard, focusedDir, focusedEntry, files, childrenByPath]) // eslint-disable-line react-hooks/exhaustive-deps

  const selectFromRoot = useCallback((entry: TreeEntry, opts?: { preview?: boolean }) => {
    onFileSelect({ ...entry, workspaceId: ws.id, rel: entry.path }, opts)
  }, [onFileSelect, ws.id])

  const isCollapsed = showHeader && collapsed

  return (
    <div className="border-b border-border/40 last:border-b-0" onMouseDownCapture={onFocus}>
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => { void uploadSelectedFiles(event.target.files) }}
      />
      {/* Root header — only shown when multiple roots are open (VS Code parity). */}
      {showHeader && (
        <div className={`group flex items-center min-h-[36px] px-2.5 sticky top-0 z-10 cursor-pointer select-none ${active ? 'bg-accent/10' : 'bg-bg-secondary hover:bg-bg-hover/60'}`}
          onClick={() => { setFocusedDir(''); onToggleCollapse() }}>
          <span className="w-[18px] h-[18px] flex items-center justify-center shrink-0">
            {collapsed ? <ChevronRight className={`w-[18px] h-[18px] ${active ? 'text-accent' : 'text-text-muted'}`} /> : <ChevronDown className={`w-[18px] h-[18px] ${active ? 'text-accent' : 'text-text-muted'}`} />}
          </span>
          <span className={`text-[16px] font-semibold tracking-wide truncate flex-1 ${active ? 'text-accent' : 'text-text-secondary'}`} title={ws.root}>{ws.name}</span>
          <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
            <IconBtn icon={FilePlus} title="New File" onClick={(e) => { e.stopPropagation(); onFocus(); setShowNew('file') }} />
            <IconBtn icon={FolderPlus} title="New Folder" onClick={(e) => { e.stopPropagation(); onFocus(); setShowNew('folder') }} />
            <IconBtn icon={RefreshCw} title="Refresh" onClick={(e) => { e.stopPropagation(); void refreshTree() }} />
            {canClose && <IconBtn icon={XIcon} title="Remove folder from workspace" onClick={(e) => { e.stopPropagation(); onClose() }} />}
          </div>
        </div>
      )}

      {!isCollapsed && (
        <>
          {showNew && (
            <InlineInput
              placeholder={showNew === 'file' ? 'filename.ext' : 'folder-name'}
              value={newName}
              onChange={setNewName}
              onSubmit={(e) => { void handleCreate(e) }}
              onBlur={() => { setShowNew(null); setNewName('') }}
            />
          )}
          {uploadStatus && (
            <div className="px-3 py-1.5 text-[11px] text-text-secondary break-words" role="status" aria-live="polite">
              {uploadStatus}
            </div>
          )}
          {renaming && (
            <InlineInput
              placeholder="new name"
              value={renameName}
              onChange={setRenameName}
              onSubmit={(e) => { void submitRename(e) }}
              onBlur={() => setRenaming(null)}
            />
          )}
          <div ref={treeRef} tabIndex={0} className="py-0.5 outline-none" onClick={(event) => {
            treeRef.current?.focus()
            if (event.target === event.currentTarget) { setFocusedDir(''); setFocusedEntry('') }
          }}>
            <div
              className="mx-1 mb-0.5 flex h-[24px] items-center gap-1.5 rounded px-2 text-[11px] text-text-muted hover:bg-bg-hover"
              onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'move' }}
              onDrop={(event) => { event.preventDefault(); handleDropPath(event, '') }}
              onContextMenu={(event) => { event.preventDefault(); setRootContext({ x: event.clientX, y: event.clientY }) }}
              onClick={() => { setFocusedDir(''); setFocusedEntry(''); treeRef.current?.focus() }}
            >
              <Folder className="h-3.5 w-3.5 text-yellow/70" /> Project root
            </div>
            {files.map((entry) => (
              <TreeNode
                key={entry.path} entry={entry} depth={0} rootId={ws.id}
                onSelect={selectFromRoot} onToggle={toggleExpand} expanded={expanded}
                childrenByPath={childrenByPath} onLoadChildren={loadChildren} selectedPath={selectedPath}
                gitMap={gitMap} presenceMap={presenceMap} clipboard={clipboard} setClipboard={setClipboard}
                onPaste={(dir) => { void handlePaste(dir) }} onDelete={handleDelete} onRename={handleRename}
                onFocusDir={setFocusedDir} onFocusEntry={setFocusedEntry}
                focusedDir={focusedDir}
                onOpenTerminal={onOpenTerminal}
                onDropPath={handleDropPath}
                onUpload={chooseUploadTarget}
                onDownload={(path) => { void downloadFile(path) }}
              />
            ))}
            {files.length === 0 && (
              <div className="px-3 py-1.5 text-[11px] text-text-muted italic">empty</div>
            )}
          </div>
          {rootContext && <ContextMenu
            x={rootContext.x}
            y={rootContext.y}
            items={[{ label: 'Upload', icon: Upload, action: () => chooseUploadTarget('') }]}
            onClose={() => setRootContext(null)}
          />}
        </>
      )}

      {confirmDelete && (
        <ConfirmDialog
          message={`Delete "${confirmDelete.split('/').pop()}"? This cannot be undone.${deleteWarning ? ' Open files have unsaved changes; deleting will discard them.' : ''}`}
          onConfirm={() => { void confirmAndDelete() }}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </div>
  )
}

export interface FileExplorerProps {
  authFetch: AuthFetch
  workspaces?: WorkspaceSummary[]
  workspaceId?: string | null
  onFileSelect: (entry: FileEntry, opts?: { preview?: boolean }) => void
  selectedPath?: string | null
  onRegisterActions?: (actions: ExplorerActions) => void
  onAddFolder?: () => void
  onCloseWorkspace?: (id: string) => void
  roster?: PresenceMember[]
  onOpenTerminal?: (wsId: string, path: string) => void
  onDeletePath?: (wsId: string, path: string) => boolean
  onDeletedPath?: (wsId: string, path: string) => void
  onPathRenamed?: (wsId: string, oldPath: string, newPath: string) => void
}

/* ── Main explorer: renders every open workspace as a root section. ── */
export default function FileExplorer({ authFetch, workspaces = [], workspaceId, onFileSelect, selectedPath, onRegisterActions, onAddFolder, onCloseWorkspace, roster = [], onOpenTerminal, onDeletePath, onDeletedPath, onPathRenamed }: FileExplorerProps) {
  const [focusedRoot, setFocusedRoot] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(workspaces.filter((ws) => ws.id !== workspaceId).map((ws) => ws.id)))
  const sectionActions = useRef<Record<string, ExplorerActions>>({})

  const register = useCallback((wsId: string, actions: ExplorerActions | null) => {
    if (actions) sectionActions.current[wsId] = actions
    else delete sectionActions.current[wsId]
  }, [])

  const roots = workspaces
  const rootIds = roots.map((ws) => ws.id).join('\0')
  const activeRoot = (focusedRoot && roots.some((r) => r.id === focusedRoot))
    ? focusedRoot
    : workspaceId && roots.some((r) => r.id === workspaceId) ? workspaceId : roots[0]?.id

  useEffect(() => {
    setCollapsed(new Set(rootIds.split('\0').filter((id) => id && id !== workspaceId)))
  }, [workspaceId, rootIds])

  // Route the command-palette / SSE global triggers to the focused root (new
  // file/folder) or fan out to every root (refresh).
  useEffect(() => {
    onRegisterActions?.({
      refresh: () => Object.values(sectionActions.current).forEach((a) => a?.refresh?.()),
      newFile: () => (activeRoot ? sectionActions.current[activeRoot] : undefined)?.newFile?.(),
      newFolder: () => (activeRoot ? sectionActions.current[activeRoot] : undefined)?.newFolder?.(),
      resetDestination: () => (activeRoot ? sectionActions.current[activeRoot] : undefined)?.resetDestination?.(),
    })
  }, [onRegisterActions, activeRoot])

  const toggleCollapse = (id: string) => setCollapsed((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })

  return (
    <div className="h-full flex flex-col bg-bg-secondary overflow-hidden">
      {/* Header — single root shows the folder name; multi-root shows "Explorer". */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-border shrink-0">
        <span className={`text-[16px] font-semibold truncate ${roots.length === 1 && roots[0].id === workspaceId ? 'text-accent' : 'text-text-secondary'}`}>
          {roots.length === 1 ? roots[0].name : 'Explorer'}
        </span>
        <div className="flex items-center gap-0.5">
          {/* New file/folder route to the focused root (used when its own header is hidden). */}
          <IconBtn icon={FilePlus} title="New File" onClick={() => (activeRoot ? sectionActions.current[activeRoot] : undefined)?.newFile?.()} />
          <IconBtn icon={FolderPlus} title="New Folder" onClick={() => (activeRoot ? sectionActions.current[activeRoot] : undefined)?.newFolder?.()} />
          {onAddFolder && <IconBtn icon={AddRoot} title="Add Folder to Workspace" onClick={onAddFolder} />}
          <IconBtn icon={RefreshCw} title="Refresh All" onClick={() => Object.values(sectionActions.current).forEach((a) => a?.refresh?.())} />
        </div>
      </div>

      {/* Roots */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden select-none" onClick={(event) => {
        if (event.target === event.currentTarget && activeRoot) sectionActions.current[activeRoot]?.resetDestination()
      }}>
        {roots.length === 0 && (
          <div className="px-3 py-4 text-[12px] text-text-muted">No folders open.</div>
        )}
        {roots.map((ws) => (
          <RootSection
            key={ws.id} ws={ws} active={ws.id === workspaceId} authFetch={authFetch}
            onFileSelect={onFileSelect} selectedPath={selectedPath} roster={roster}
            register={register}
            showHeader={roots.length > 1}
            collapsed={collapsed.has(ws.id)}
            onToggleCollapse={() => toggleCollapse(ws.id)}
            onFocus={() => setFocusedRoot(ws.id)}
            canClose={roots.length > 1 && !!onCloseWorkspace}
            onClose={() => onCloseWorkspace?.(ws.id)}
            onOpenTerminal={onOpenTerminal}
            onDeletePath={onDeletePath}
            onDeletedPath={onDeletedPath}
            onPathRenamed={onPathRenamed}
          />
        ))}
      </div>
    </div>
  )
}

interface IconBtnProps {
  icon: ComponentType<{ className?: string }>
  title: string
  onClick: (e: MouseEvent<HTMLButtonElement>) => void
}

function IconBtn({ icon: Icon, title, onClick }: IconBtnProps) {
  return (
    <button
      onClick={onClick}
      title={title}
      className="w-6 h-6 flex items-center justify-center rounded-md text-text-muted hover:text-text-primary hover:bg-bg-hover transition-colors"
    >
      <Icon className="w-3.5 h-3.5" />
    </button>
  )
}
