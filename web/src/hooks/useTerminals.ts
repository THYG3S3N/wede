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
function initialStates(): WorkspaceStates {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey) || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as WorkspaceStates
  } catch { /* ignore */ }
  return {}
}
let nextId = 1
function allocateId(states: WorkspaceStates): number {
  const allIds = Object.values(states).flatMap((s) => (s?.terminals || []).map((t) => t.id))
  nextId = Math.max(nextId, ...allIds, 0) + 1
  return nextId - 1
}
const defaultState = (): WorkspaceState => ({ terminals: [], activeId: 0 })
export function useTerminals(authFetch: AuthFetch | null | undefined, workspaceId: string | null | undefined, sync: UseTerminalsSync = {}) {
  const { sendTerminals, onTerminals } = sync
  const key = workspaceId || '__default__'
  const activeWorkspaceRef = useRef(key)
  activeWorkspaceRef.current = key
  const statesRef = useRef<WorkspaceStates>(initialStates())
  const [revision, setRevision] = useState(0)
  const state = statesRef.current[key] || defaultState()
  if (!statesRef.current[key]) statesRef.current[key] = state
  const hydratedRef = useRef<Record<string, boolean>>({})
  if (state.terminals.length === 0 && (!workspaceId || hydratedRef.current[key] === true)) {
    const id = allocateId(statesRef.current)
    state.terminals.push({ id, name: `Terminal ${id}` })
    state.activeId = id
  }
  const didHydrate = hydratedRef.current[key] === true
  const terminals = state.terminals
  const activeId = state.activeId
  const termRefs = useRef<Record<number, TerminalHandle>>({})
  const workspaceGenerationRef = useRef(0)
  const applyingRemoteRef = useRef(false)
  const applyingRemoteWorkspaceRef = useRef<string | null>(null)
  const applyingRemoteGenerationRef = useRef(0)
  const pendingInitialRef = useRef(false)
  const pendingInitialWorkspaceRef = useRef<string | null>(null)
  const pendingInitialTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingInitialGenerationRef = useRef(0)
  const pendingInitialTimerKeyRef = useRef<string | null>(null)
  const [terminalError, setTerminalError] = useState<string | null>(null)
  useEffect(() => {
    setTerminalError(null)
    return () => { if (pendingInitialTimerRef.current) clearTimeout(pendingInitialTimerRef.current) }
  }, [key])
  const updateState = useCallback((updater: (prev: WorkspaceState) => WorkspaceState) => {
    statesRef.current[key] = updater(statesRef.current[key] || defaultState())
    setRevision((n) => n + 1)
  }, [key])

  // Each workspace gets its own collaboration subscription and stale callbacks are ignored.
  useEffect(() => {
    const workspaceGeneration = workspaceGenerationRef.current
    if (!onTerminals) return undefined
    const unsubscribe = onTerminals((list) => {
      if (workspaceGenerationRef.current !== workspaceGeneration) return
      if (activeWorkspaceRef.current !== key) return
      updateState((prev) => {
        const ids = new Set(prev.terminals.map((t) => t.id))
        const additions = (list || []).filter((t) => t && typeof t.id === 'number' && !ids.has(t.id))
          .map((t) => ({ id: t.id, name: t.name || `Terminal ${t.id}` }))
        if (!additions.length) return prev
        applyingRemoteRef.current = true
        applyingRemoteWorkspaceRef.current = key
        const remoteGeneration = ++applyingRemoteGenerationRef.current
        pendingInitialRef.current = true
        pendingInitialWorkspaceRef.current = key
        const pendingGeneration = ++pendingInitialGenerationRef.current
        pendingInitialTimerKeyRef.current = key
        if (pendingInitialTimerRef.current) clearTimeout(pendingInitialTimerRef.current)
        pendingInitialTimerRef.current = setTimeout(() => { if (pendingInitialGenerationRef.current === pendingGeneration) pendingInitialRef.current = false }, 0)
        setTimeout(() => { if (applyingRemoteGenerationRef.current === remoteGeneration) applyingRemoteRef.current = false }, 0)
        return { ...prev, terminals: [...prev.terminals, ...additions].sort((a, b) => a.id - b.id) }
      })
    })
    return () => { unsubscribe() }
  }, [key, onTerminals, updateState])

  useEffect(() => {
    if (pendingInitialRef.current && pendingInitialWorkspaceRef.current === key) { pendingInitialRef.current = false; if (pendingInitialTimerRef.current) clearTimeout(pendingInitialTimerRef.current); return }
    if (pendingInitialRef.current && pendingInitialTimerKeyRef.current !== key) return
    if (applyingRemoteRef.current && applyingRemoteWorkspaceRef.current === key) { applyingRemoteRef.current = false; return }
    if (applyingRemoteRef.current && applyingRemoteWorkspaceRef.current !== key) return
    sendTerminals?.(terminals.map(({ id, name }) => ({ id, name })))
  }, [key, revision, sendTerminals, terminals])

  // Reload metadata and reconcile every workspace independently, recovering sessions absent locally.
  useEffect(() => {
    const workspaceGeneration = ++workspaceGenerationRef.current
    if (!authFetch || !workspaceId) {
      hydratedRef.current[key] = true
      return () => { if (workspaceGenerationRef.current === workspaceGeneration) workspaceGenerationRef.current++ }
    }
    authFetch(workspaceUrl(workspaceId, '/terminal/sessions'))
      .then((res) => { if (!res.ok) throw new Error('Failed to list terminal sessions'); return res.json() })
      .then((data: { sessions?: string[] }) => {
        if (workspaceGenerationRef.current !== workspaceGeneration) return
        hydratedRef.current[key] = true
        const ids = new Set((data.sessions || []).filter((id) => /^term-\d+$/.test(id)).map((id) => Number(id.slice(5))))
        updateState((prev) => {
          const byId = new Map(prev.terminals.map((t) => [t.id, t]))
          for (const id of ids) if (!byId.has(id)) byId.set(id, { id, name: `Terminal ${id}` })
          const next = [...byId.values()].filter((t) => ids.has(t.id) || Boolean(t.initial)).sort((a, b) => a.id - b.id)
          const activeId = next.some((t) => t.id === prev.activeId) ? prev.activeId : (next[0]?.id || allocateId(statesRef.current))
          return { terminals: next, activeId }
        })
      }).catch(() => { if (workspaceGenerationRef.current === workspaceGeneration) hydratedRef.current[key] = true })
    return () => { if (workspaceGenerationRef.current === workspaceGeneration) workspaceGenerationRef.current++ }
  }, [authFetch, workspaceId, key, updateState])

  useEffect(() => {
    if (didHydrate && statesRef.current[key]?.terminals.length === 0) {
      const id = allocateId(statesRef.current)
      updateState(() => ({ terminals: [{ id, name: `Terminal ${id}` }], activeId: id }))
    }
  }, [didHydrate, key, revision, updateState])

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(statesRef.current)) } catch { /* ignore */ }
  }, [key, revision])

  const setActiveId = useCallback((id: number) => updateState((prev) => ({ ...prev, activeId: id })), [updateState])
  const addTerminal = useCallback((name?: string, initial?: string) => {
    const id = allocateId(statesRef.current)
    updateState((prev) => ({ terminals: [...prev.terminals, { id, name: name || `Terminal ${id}`, initial: initial || undefined }], activeId: id }))
    return id
  }, [updateState])
  const clearInitial = useCallback((id: number) => updateState((prev) => ({ ...prev, terminals: prev.terminals.map((t) => t.id === id ? { ...t, initial: undefined } : t) })), [updateState])
  const renameTerminal = useCallback((id: number, name: string | null | undefined) => {
    const v = (name || '').trim()
    if (v) updateState((prev) => ({ ...prev, terminals: prev.terminals.map((t) => t.id === id ? { ...t, name: v, manual: true } : t) }))
  }, [updateState])
  const autoNameTerminal = useCallback((id: number, title: string | null | undefined) => updateState((prev) => ({ ...prev, terminals: applyAutoName(prev.terminals, id, title) })), [updateState])
  const closeTerminal = useCallback(async (id: number) => {
    if (!authFetch || !workspaceId) {
      setTerminalError('Could not close terminal. Please try again.')
      return
    }
    const closingWorkspace = key
    try {
      setTerminalError(null)
      const current = statesRef.current[closingWorkspace]
      if (!current?.terminals.some((terminal) => terminal.id === id)) return
      const res = await authFetch(workspaceUrl(workspaceId, `/terminal/sessions/${encodeURIComponent(`term-${id}`)}`), { method: 'DELETE' })
      if (!res.ok) throw new Error(`Failed to close terminal (${res.status})`)
      if (activeWorkspaceRef.current !== closingWorkspace) return
      const currentState = statesRef.current[closingWorkspace]
      if (currentState && currentState.terminals.length === 1 && currentState.terminals[0].id === id) {
        // Keep a client-only placeholder so the UI remains usable; reconciliation
        // replaces it when a new backend session is created.
        updateState(() => ({ terminals: [], activeId: 0 }))
        return
      }
      updateState((prev) => {
        const next = prev.terminals.filter((t) => t.id !== id)
        const nextActive = prev.activeId === id ? (next[next.length - 1]?.id ?? 0) : prev.activeId
        return { terminals: next, activeId: nextActive }
      })
    } catch (error) {
      console.error('Unable to close terminal session', error)
      setTerminalError('Could not close terminal. Please try again.')
      window.dispatchEvent(new CustomEvent('wede:terminal-error', { detail: 'Could not close terminal. Please try again.' }))
    }
  }, [authFetch, workspaceId, key, updateState])
  return { terminals, activeId, setActiveId, addTerminal, closeTerminal, clearInitial, renameTerminal, autoNameTerminal, termRefs, terminalError }
}
