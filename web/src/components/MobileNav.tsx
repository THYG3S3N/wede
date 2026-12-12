import { Files, Code, TerminalSquare, GitBranch, Menu } from 'lucide-react'

export interface MobileNavProps {
  active: string
  onSelect: (id: string) => void
  hasModified: boolean
  gitBadge?: { count: number; color: 'orange' | 'green' | 'purple' }
}

const tabs = [
  { id: 'files', icon: Files, label: 'Files' },
  { id: 'code', icon: Code, label: 'Code' },
  { id: 'terminal', icon: TerminalSquare, label: 'Terminal' },
  { id: 'git', icon: GitBranch, label: 'Git' },
  { id: 'menu', icon: Menu, label: 'More' },
]

export default function MobileNav({ active, onSelect, hasModified, gitBadge }: MobileNavProps) {
  return (
    <nav className="flex items-stretch bg-bg-tertiary border-t border-border mobile-safe-bottom">
      {tabs.map(({ id, icon: Icon, label }) => {
        const isActive = active === id
        return (
          <button
            key={id}
            onClick={() => onSelect(id)}
            className={`flex-1 flex flex-col items-center justify-center py-2 gap-0.5 transition-colors relative ${
              isActive ? 'text-accent' : 'text-text-muted'
            }`}
          >
            {isActive && (
              <div className="absolute top-0 left-1/4 right-1/4 h-0.5 bg-accent rounded-b" />
            )}
            <div className="relative">
              <Icon className="w-5 h-5" />
              {id === 'code' && hasModified && (
                <div className="absolute -top-0.5 -right-0.5 w-2 h-2 bg-accent rounded-full" />
              )}
              {id === 'git' && gitBadge && (
                <span className={`absolute -top-1 -right-2 min-w-[14px] h-3.5 px-0.5 flex items-center justify-center rounded-full text-[9px] font-bold text-white leading-none ${gitBadge.color === 'orange' ? 'bg-peach' : gitBadge.color === 'green' ? 'bg-green' : 'bg-mauve'}`}>
                  {gitBadge.count > 99 ? '99+' : gitBadge.count}
                </span>
              )}
            </div>
            <span className="text-[10px] font-medium">{label}</span>
          </button>
        )
      })}
    </nav>
  )
}
