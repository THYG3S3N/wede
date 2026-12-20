import { useCallback, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import { Check, Send, X, XCircle } from 'lucide-react'
import type { ITheme } from '@xterm/xterm'
import Terminal from './Terminal'
import type { TerminalHandle } from '../types'

interface CopilotPanelProps {
  token: string
  workspaceId: string | null
  workspace: string | null
  terminalTheme?: ITheme
  onClose: () => void
}

export default function CopilotPanel({ token, workspaceId, workspace, terminalTheme, onClose }: CopilotPanelProps) {
  const terminalRef = useRef<TerminalHandle>(null)
  const [prompt, setPrompt] = useState('')

  const shellQuote = useCallback((value: string) => `'${value.replace(/'/g, `'\\''`)}'`, [])
  const root = (workspace || '').replace(/\/+$/, '')
  const initialCommand = root ? `cd ${shellQuote(root)} && copilot -C ${shellQuote(root)}` : 'copilot'

  const send = useCallback((value: string) => {
    terminalRef.current?.send(value)
  }, [])

  const sendPrompt = useCallback(() => {
    const value = prompt.trim()
    if (!value) return
    send(`${value}\r`)
    setPrompt('')
  }, [prompt, send])

  const handleKey = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      sendPrompt()
    }
  }, [sendPrompt])

  const handlePrompt = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    setPrompt(event.target.value)
  }, [])

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="h-10 px-3 border-b border-border flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-2 h-2 rounded-full bg-accent shrink-0" />
          <span className="text-[12px] font-semibold text-text-primary truncate">GitHub Copilot</span>
        </div>
        <button onClick={onClose} title="Close Copilot" className="p-1 text-text-muted hover:text-text-primary hover:bg-bg-hover rounded">
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 min-h-0 bg-bg-primary">
        <Terminal
          ref={terminalRef}
          token={token}
          workspaceId={workspaceId}
          sessionId={`copilot-${workspaceId || 'none'}`}
          visible
          terminalTheme={terminalTheme}
          initialCommand={initialCommand}
        />
      </div>

      <div className="shrink-0 border-t border-border px-3 py-2 space-y-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => send('y\r')}
            className="flex items-center gap-1 px-2 py-1.5 rounded-md border border-green/40 text-green hover:bg-green/10 text-[11px]"
          >
            <Check className="w-3.5 h-3.5" /> Ja
          </button>
          <button
            type="button"
            onClick={() => send('n\r')}
            className="flex items-center gap-1 px-2 py-1.5 rounded-md border border-red/40 text-red hover:bg-red/10 text-[11px]"
          >
            <XCircle className="w-3.5 h-3.5" /> Nej
          </button>
        </div>
        <div className="flex gap-2 items-end">
          <textarea
            value={prompt}
            onChange={handlePrompt}
            onKeyDown={handleKey}
            placeholder="Beskriv hvad Copilot skal gøre…"
            rows={2}
            className="flex-1 min-h-[40px] max-h-24 resize-none rounded-md border border-border bg-bg-input px-3 py-2 text-[12px] text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent/60"
          />
          <button
            type="button"
            onClick={sendPrompt}
            disabled={!prompt.trim()}
            title="Send"
            className="h-10 w-10 flex items-center justify-center rounded-md bg-accent text-white disabled:opacity-30"
          >
            <Send className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  )
}
