// Terminal metadata is stored per workspace; PTYs remain owned by the backend.
import { useState, useCallback, useEffect, useRef } from 'react'
import { workspaceUrl } from '../api'
import { applyAutoName } from '../lib/terminalName'
import type { AuthFetch, TerminalSession, TerminalHandle } from '../types'

type TerminalsList = Pick<TerminalSession, 'id' | 'name'>[]
export interface UseTerminalsSync {
  sendTerminals?: (list: TerminalsList) => void
  onTerminals?: (cb: (list: TerminalsList) => void) => () => void
}
type WorkspaceState = { terminals: TerminalSession[]; activeId: number }
type WorkspaceStates = Record<string, WorkspaceState>
const storageKey = 'wede_terminals_by_workspace'
function loadStates(): WorkspaceStates {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey) || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const states = parsed as WorkspaceStates
    // One-time cleanup of previously persisted one-shot task commands.
    for (const state of Object.values(states)) if (state?.terminals) state.terminals = state.terminals.map((terminal) => {
      const { initial: _initial, ...persisted } = terminal
      return persisted
    })
    return states
  } catch { return {} }
}
let nextId = 1
function allocateId(states: WorkspaceStates): number {
  const ids = Object.values(states).flatMap((state) => (state?.terminals || []).map(({ id }) => id))
  nextId = Math.max(nextId, ...ids, 0) + 1
  return nextId - 1
}
const emptyState = (): WorkspaceState => ({ terminals: [], activeId: 0 })
export function useTerminals(authFetch: AuthFetch | null | undefined, workspaceId: string | null | undefined, sync: UseTerminalsSync = {}) {
  const { sendTerminals, onTerminals } = sync
  const key = workspaceId || '__default__'
  const [states, setStates] = useState<WorkspaceStates>(loadStates)
  const [initialCommands, setInitialCommands] = useState<Record<number, { key: string; command: string }>>({})
  const [terminalError, setTerminalError] = useState<string | null>(null)
  const termRefs = useRef<Record<number, TerminalHandle>>({})
  const state = states[key] || emptyState()
  const activeWorkspaceRef = useRef(key)
  activeWorkspaceRef.current = key

  const updateWorkspace = useCallback((workspaceKey: string, update: (previous: WorkspaceState) => WorkspaceState) => {
    setStates((previous) => ({ ...previous, [workspaceKey]: update(previous[workspaceKey] || emptyState()) }))
  }, [])

  // Ignore responses after the active workspace changes or this request is cleaned up.
  useEffect(() => {
    if (!authFetch || !workspaceId) return undefined
    let stale = false
    const workspaceKey = key
    authFetch(workspaceUrl(workspaceId, '/terminal/sessions'))
      .then((response) => { if (!response.ok) throw new Error('Failed to list terminal sessions'); return response.json() })
      .then((data: { sessions?: string[] }) => {
        if (stale || activeWorkspaceRef.current !== workspaceKey) return
        const ids = new Set((data.sessions || []).filter((id) => /^term-\d+$/.test(id)).map((id) => Number(id.slice(5))))
        updateWorkspace(workspaceKey, (previous) => {
          const known = new Map(previous.terminals.map((terminal) => [terminal.id, terminal]))
          for (const id of ids) if (!known.has(id)) known.set(id, { id, name: `Terminal ${id}` })
          const terminals = [...known.values()].filter((terminal) => ids.has(terminal.id)).sort((a, b) => a.id - b.id)
          const activeId = terminals.some((terminal) => terminal.id === previous.activeId) ? previous.activeId : (terminals[0]?.id || 0)
          return { terminals, activeId }
        })
      }).catch(() => {})
    return () => { stale = true }
  }, [authFetch, workspaceId, key, updateWorkspace])

  // Collaboration updates are additive. A single guard suppresses the local echo.
  const collaborationUpdateRef = useRef(false)
  useEffect(() => {
    if (!onTerminals) return undefined
    return onTerminals((list) => {
      if (activeWorkspaceRef.current !== key) return
      updateWorkspace(key, (previous) => {
        const existing = new Set(previous.terminals.map(({ id }) => id))
        const additions = (list || []).filter((terminal) => terminal && typeof terminal.id === 'number' && !existing.has(terminal.id))
          .map(({ id, name }) => ({ id, name: name || `Terminal ${id}` }))
        if (!additions.length) return previous
        collaborationUpdateRef.current = true
        return { ...previous, terminals: [...previous.terminals, ...additions].sort((a, b) => a.id - b.id) }
      })
    })
  }, [key, onTerminals, updateWorkspace])

  useEffect(() => {
    if (collaborationUpdateRef.current) { collaborationUpdateRef.current = false; return }
    sendTerminals?.(state.terminals.map(({ id, name }) => ({ id, name })))
  }, [key, state.terminals, sendTerminals])

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(states)) } catch { /* ignore */ }
  }, [states])

  const setActiveId = useCallback((id: number) => updateWorkspace(key, (previous) => ({ ...previous, activeId: id })), [key, updateWorkspace])
  const addTerminal = useCallback((name?: string, initial?: string) => {
    const id = allocateId(states)
    updateWorkspace(key, (previous) => ({
      terminals: [...previous.terminals, { id, name: name || `Terminal ${id}` }],
      activeId: id,
    }))
    // The command is supplied directly to Terminal, never stored in workspace state/localStorage.
    if (initial) setInitialCommands((current) => ({ ...current, [id]: { key, command: initial } }))
    return id
  }, [key, states, updateWorkspace])
  const clearInitial = useCallback((id: number) => setInitialCommands((current) => {
    const next = { ...current }
    delete next[id]
    return next
  }), [])
  const renameTerminal = useCallback((id: number, name: string | null | undefined) => {
    const value = (name || '').trim()
    if (value) updateWorkspace(key, (previous) => ({ ...previous, terminals: previous.terminals.map((terminal) => terminal.id === id ? { ...terminal, name: value, manual: true } : terminal) }))
  }, [key, updateWorkspace])
  const autoNameTerminal = useCallback((id: number, title: string | null | undefined) => updateWorkspace(key, (previous) => ({ ...previous, terminals: applyAutoName(previous.terminals, id, title) })), [key, updateWorkspace])
  const closeTerminal = useCallback(async (id: number) => {
    if (!authFetch || !workspaceId) { setTerminalError('Could not close terminal. Please try again.'); return }
    const workspaceKey = key
    try {
      setTerminalError(null)
      const response = await authFetch(workspaceUrl(workspaceId, `/terminal/sessions/${encodeURIComponent(`term-${id}`)}`), { method: 'DELETE' })
      if (!response.ok) throw new Error(`Failed to close terminal (${response.status})`)
      updateWorkspace(workspaceKey, (previous) => {
        const terminals = previous.terminals.filter((terminal) => terminal.id !== id)
        const activeId = previous.activeId === id ? (terminals[terminals.length - 1]?.id || 0) : previous.activeId
        return { terminals, activeId }
      })
      setInitialCommands((current) => {
        const command = current[id]
        if (!command || command.key !== workspaceKey) return current
        const next = { ...current }
        delete next[id]
        return next
      })
      setTerminalError(null)
    } catch (error) {
      console.error('Unable to close terminal session', error)
      setTerminalError('Could not close terminal. Please try again.')
    }
  }, [authFetch, workspaceId, key, updateWorkspace])

  const terminals = state.terminals.map((terminal) => {
    const pending = initialCommands[terminal.id]
    return pending?.key === key ? { ...terminal, initial: pending.command } : terminal
  })
  return { terminals, activeId: state.activeId, setActiveId, addTerminal, closeTerminal, clearInitial, renameTerminal, autoNameTerminal, termRefs, terminalError }
}
