import { useState, useMemo, useEffect } from 'react'
import { ChevronRight, ChevronDown, GitBranch } from 'lucide-react'
import GitPanel, { type GitStatusSnapshot } from './GitPanel'
import { makeWsFetch } from '../lib/wsScope'
import type { AuthFetch, WorkspaceSummary } from '../types'

// GitPanels — multi-root Source Control. Each open workspace is its own git repo
// (commits/branches are inherently per-repo), so we stack a full GitPanel per
// root in collapsible sections, exactly like VS Code shows multiple repositories.
// A single root renders the bare GitPanel so the common case is unchanged.
//
// Each section gets a workspace-scoped fetch so its GitPanel — unmodified — acts
// on that repo alone.
interface GitPanelsProps {
  authFetch: AuthFetch
  workspaces?: WorkspaceSummary[]
  visible: boolean
  workspaceId?: string | null
  status?: GitStatusSnapshot & { workspaceId: string | null }
  onStatusChange?: (workspaceId: string, status: GitStatusSnapshot) => void
  readOnly?: boolean
  onOpenGraph?: () => void
}

export default function GitPanels({ authFetch, workspaces = [], workspaceId, status, onStatusChange, visible, readOnly = false, onOpenGraph }: GitPanelsProps) {
  const roots: WorkspaceSummary[] = workspaces
  const activeWorkspaceId = workspaceId ?? roots[0]?.id ?? null
  const [expandedWorkspace, setExpandedWorkspace] = useState<string | null>(activeWorkspaceId)

  useEffect(() => {
    setExpandedWorkspace(activeWorkspaceId)
  }, [activeWorkspaceId])

  if (roots.length === 0) {
    return <GitPanel authFetch={authFetch} visible={visible} readOnly={readOnly}
      externalStatus={status?.workspaceId === workspaceId ? status : undefined}
      onStatusChange={(nextStatus) => { if (workspaceId) onStatusChange?.(workspaceId, nextStatus) }} onOpenGraph={onOpenGraph} />
  }
  return (
    <div className="h-full flex flex-col bg-bg-secondary overflow-hidden">
      <div className="flex-1 overflow-y-auto min-h-0">
        {roots.map((ws) => (
          <RepoSection key={ws.id} ws={ws} authFetch={authFetch} parentVisible={visible} readOnly={readOnly}
            externalStatus={status?.workspaceId === ws.id ? status : undefined} onStatusChange={onStatusChange}
            active={ws.id === activeWorkspaceId} open={expandedWorkspace === ws.id}
            onToggle={() => setExpandedWorkspace((current) => current === ws.id ? null : ws.id)} onOpenGraph={onOpenGraph} />
        ))}
      </div>
    </div>
  )
}

interface RepoSectionProps {
  ws: WorkspaceSummary
  authFetch: AuthFetch
  parentVisible: boolean
  readOnly: boolean
  externalStatus?: GitStatusSnapshot & { workspaceId: string | null }
  onStatusChange?: (workspaceId: string, status: GitStatusSnapshot) => void
  active: boolean
  open: boolean
  onToggle: () => void
  onOpenGraph?: () => void
}

function RepoSection({ ws, authFetch, parentVisible, readOnly, externalStatus, onStatusChange, active, open, onToggle, onOpenGraph }: RepoSectionProps) {

  // Pin every /api/git|files/... call this GitPanel makes to this workspace.
  const wsFetch = useMemo(() => makeWsFetch(authFetch, ws.id), [authFetch, ws.id])

  return (
    <div className="border-b border-border/50">
      <button
        onClick={onToggle}
        className={`w-full flex items-center gap-2 px-2.5 min-h-[36px] sticky top-0 z-10 select-none transition-colors ${active ? 'bg-accent/10 text-accent' : 'bg-bg-secondary text-text-secondary hover:bg-bg-hover/60'}`}>
        {open ? <ChevronDown className={`w-[18px] h-[18px] shrink-0 ${active ? 'text-accent' : 'text-text-muted'}`} /> : <ChevronRight className={`w-[18px] h-[18px] shrink-0 ${active ? 'text-accent' : 'text-text-muted'}`} />}
        <GitBranch className={`w-[18px] h-[18px] shrink-0 ${active ? 'text-accent' : 'text-text-muted'}`} />
        <span className={`text-[16px] font-semibold tracking-wide truncate ${active ? 'text-accent' : 'text-text-secondary'}`} title={ws.root}>{ws.name}</span>
      </button>
      {open && (
        // Bounded height so several repos share the sidebar without one dominating.
        <div className="max-h-[60vh] overflow-hidden flex flex-col">
          <GitPanel authFetch={wsFetch} visible={parentVisible && open} readOnly={readOnly}
            externalStatus={externalStatus} onStatusChange={(status) => onStatusChange?.(ws.id, status)} onOpenGraph={onOpenGraph} />
        </div>
      )}
    </div>
  )
}
