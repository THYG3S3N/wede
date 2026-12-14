// Package workspace introduces the multi-project ("workspace") model that replaces wede's
// former single global workspace. Each Workspace owns an isolated project root via its
// own folder.Manager, which satisfies the WorkspaceProvider interface that the
// files/git/search/filewatcher/terminal/lsp handlers depend on. A RoomManager owns
// the set of live workspaces.
//
// This is the backbone of the collaborative rebuild: per-workspace state instead of one
// global singleton. Route-scoping of the per-workspace services (/api/workspaces/{id}/...) is
// layered on in subsequent slices; this file establishes the registry and lifecycle.
package workspace

import (
	"context"
	"crypto/rand"
	"errors"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	ywebsocket "github.com/reearth/ygo/provider/websocket"

	"wede/backend/internal/apiclient"
	"wede/backend/internal/chat"
	"wede/backend/internal/collab"
	"wede/backend/internal/collabdoc"
	"wede/backend/internal/dap"
	"wede/backend/internal/files"
	"wede/backend/internal/filewatcher"
	"wede/backend/internal/folder"
	"wede/backend/internal/git"
	"wede/backend/internal/lsp"
	"wede/backend/internal/presence"
	"wede/backend/internal/search"
	"wede/backend/internal/terminal"
)

// Workspace is one open project. It is rooted at an immutable path on disk, surfaced
// through its folder.Manager (which the per-workspace service handlers consume).
// The service handlers (files/git/search) are constructed lazily and bound to
// this workspace's workspace, so each workspace operates on its own isolated root.
type Workspace struct {
	ID   string
	Name string
	order int

	ws *folder.Manager

	// frameAncestors is threaded into the terminal/lsp WebSocket origin checks.
	frameAncestors string

	mu          sync.Mutex
	files       *files.Handler
	git         *git.Handler
	search      *search.Handler
	watcher     *filewatcher.Handler
	terminal    *terminal.Handler
	lsp         *lsp.Handler
	dap         *dap.Handler
	presence    *presence.Hub
	collab      *collab.Handler
	chatPublic  *chat.Hub
	chatPrivate *chat.Hub
	apiClient   *apiclient.Handler
	docs        *collabdoc.DocStore
	docServer   *ywebsocket.Server         // ygo sync+awareness WS server (one doc per file)
	docPersist  *collabdoc.DiskPersistence // seeds from + writes back to disk
	closing bool
}

// Workspace returns the workspace's folder.Manager, satisfying the WorkspaceProvider
// interfaces (Current/OnChange) the service handlers require.
func (r *Workspace) Folder() *folder.Manager { return r.ws }

// Root is the absolute project path this workspace is pinned to.
func (r *Workspace) Root() string { return r.ws.Current() }

// Files returns this workspace's files handler, bound to the workspace's workspace.
func (r *Workspace) Files() *files.Handler {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.files == nil {
		r.files = files.New(r.ws)
	}
	return r.files
}

// Git returns this workspace's git handler, bound to the workspace's workspace.
func (r *Workspace) Git() *git.Handler {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.git == nil {
		r.git = git.New(r.ws)
	}
	return r.git
}

// Search returns this workspace's search handler, bound to the workspace's workspace.
func (r *Workspace) Search() *search.Handler {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.search == nil {
		r.search = search.New(r.ws)
	}
	return r.search
}

// Watcher returns this workspace's filewatcher, lazily starting an fsnotify watch on
// the workspace's root on first use.
func (r *Workspace) Watcher() *filewatcher.Handler {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.watcher == nil {
		r.watcher = filewatcher.New(r.ws)
		if r.closing { r.watcher.Close() }
	}
	return r.watcher
}

// Terminal returns this workspace's terminal handler (shared PTY sessions), lazily
// constructed and bound to the workspace's root.
func (r *Workspace) Terminal() *terminal.Handler {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.terminal == nil {
		r.terminal = terminal.New(r.ws, r.frameAncestors)
		if r.closing { r.terminal.Close() }
	}
	return r.terminal
}

// LSP returns this workspace's language-server proxy, lazily constructed and bound to
// the workspace's root.
func (r *Workspace) LSP() *lsp.Handler {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.lsp == nil {
		r.lsp = lsp.New(r.ws, r.frameAncestors)
		if r.closing { r.lsp.Close() }
	}
	return r.lsp
}

// DAP returns this workspace's debug-adapter proxy, lazily created on first use.
func (r *Workspace) DAP() *dap.Handler {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dap == nil {
		r.dap = dap.New(r.ws, r.frameAncestors)
		if r.closing { r.dap.Close() }
	}
	return r.dap
}

// Presence returns this workspace's presence hub (who is connected and what they are
// viewing), lazily created on first use.
func (r *Workspace) Presence() *presence.Hub {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.presence == nil {
		r.presence = presence.NewHub()
		if r.closing { r.presence.Close() }
	}
	return r.presence
}

// Collab returns this workspace's collaboration WebSocket handler, bound to the
// workspace's presence hub. Lazily created on first use.
func (r *Workspace) Collab() *collab.Handler {
	hub := r.Presence() // acquires/releases r.mu internally; must not hold it here
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.collab == nil {
		r.collab = collab.New(r.frameAncestors, hub)
		if r.closing { r.collab.Close() }
	}
	return r.collab
}

// Chat returns this workspace's chat hub for the given channel ("public" or
// "private"; anything else falls back to public), lazily created on first use.
// Public persists to <root>/.wede/chat.md (committed, LLM-readable) and polls git
// for activity; private persists to <root>/.wede/private/chat.md, which wede
// gitignores by default.
//
//	GET /api/workspaces/{id}/chat?channel=public|private -> Chat(channel).HandleWS
func (r *Workspace) Chat(channel string) *chat.Hub {
	// .wede lives under the chosen host folder (root/host); git still resolves
	// upward from there, so the chat hub gets the correct .wede location.
	hostRoot := r.wedeHostRoot() // reads ws.Current() + persisted host; does not take r.mu
	r.mu.Lock()
	defer r.mu.Unlock()
	if channel == chat.ChannelPrivate {
		if r.chatPrivate == nil {
			r.chatPrivate = chat.NewHub(hostRoot, chat.ChannelPrivate, r.frameAncestors)
			if r.closing { r.chatPrivate.Close() }
		}
		return r.chatPrivate
	}
	if r.chatPublic == nil {
		r.chatPublic = chat.NewHub(hostRoot, chat.ChannelPublic, r.frameAncestors)
		if r.closing { r.chatPublic.Close() }
	}
	return r.chatPublic
}

// APIClient returns this workspace's built-in HTTP API client (Postman-style),
// persisting requests/environments under the workspace's .wede directory. The
// bound wedeDir resolver is read per-request, so it follows .wede relocation.
func (r *Workspace) APIClient() *apiclient.Handler {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.apiClient == nil {
		r.apiClient = apiclient.New(r.WedeDir)
	}
	return r.apiClient
}

// Docs returns this workspace's collaborative document store (server-authoritative
// CRDT doc per open file), lazily created on first use.
func (r *Workspace) Docs() *collabdoc.DocStore {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.docs == nil {
		r.docs = collabdoc.NewDocStore()
		if r.closing { r.docs.CloseAll() }
	}
	return r.docs
}

// DocServer returns this workspace's ygo collaboration server (y-protocols sync +
// awareness), lazily created. The provider "workspace" name is a file's workspace-relative
// path; documents are seeded from disk via DiskPersistence rooted at this workspace.
func (r *Workspace) DocServer() *ywebsocket.Server {
	root := r.Root() // reads ws.Current(); does not take r.mu
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.docServer == nil {
		persist := collabdoc.NewDiskPersistence(root)
		srv := ywebsocket.NewServerWithPersistence(persist)
		persist.SetProvider(srv) // enable debounced write-back of edits to disk
		if r.frameAncestors != "" {
			srv.AllowedOrigins = strings.Fields(r.frameAncestors)
		}
		r.docServer = srv
		r.docPersist = persist
		if r.closing {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = srv.Shutdown(ctx); cancel(); persist.Stop()
		}
	}
	return r.docServer
}

// shutdown tears down the workspace's long-lived subsystems. Called by Manager.Close.
func (r *Workspace) shutdown() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closing = true
	if r.watcher != nil {
		r.watcher.Close()
		r.watcher = nil
	}
	if r.terminal != nil {
		r.terminal.Close()
		r.terminal = nil
	}
	if r.lsp != nil {
		r.lsp.Close()
		r.lsp = nil
	}
	if r.collab != nil { r.collab.Close(); r.collab = nil }
	if r.dap != nil {
		r.dap.Close()
		r.dap = nil
	}
	if r.presence != nil {
		r.presence.Close()
		r.presence = nil
	}
	if r.chatPublic != nil {
		r.chatPublic.Close()
		r.chatPublic = nil
	}
	if r.chatPrivate != nil {
		r.chatPrivate.Close()
		r.chatPrivate = nil
	}
	if r.docs != nil {
		r.docs.CloseAll()
		r.docs = nil
	}
	if r.docPersist != nil {
		r.docPersist.Stop() // final flush of pending edits while docs are still alive
		r.docPersist = nil
	}
	if r.docServer != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		r.docServer.Shutdown(ctx) //nolint:errcheck
		cancel()
		r.docServer = nil
	}
}

// Manager owns the set of live workspaces. Safe for concurrent use.
type Manager struct {
	mu             sync.RWMutex
	workspaces     map[string]*Workspace
	order          []string // preserves creation order for stable listing
	frameAncestors string   // threaded into per-workspace terminal/lsp origin checks
	allowedRoot    string   // base dir under which new workspaces may be created ("" = no restriction)
	registryPath   string
	registryErr error
	unavailable []persistedWorkspace
	nextOrder int
}

type persistedWorkspace struct {
	ID string `json:"id"`
	Name string `json:"name"`
	Root string `json:"root"`
	Order int `json:"order"`
}

var ErrWorkspaceNotFound = errors.New("workspace not found")

// NewManager returns an empty Manager. frameAncestors mirrors the frame_ancestors
// config and is passed to each workspace's terminal/lsp handlers for WebSocket
// origin checking. allowedRoot is the base directory under which new workspaces
// may be created (see folder.ValidateRoot); an empty value disables that check.
func NewManager(frameAncestors, allowedRoot string) *Manager {
	home, _ := os.UserHomeDir()
	return &Manager{workspaces: make(map[string]*Workspace), frameAncestors: frameAncestors, allowedRoot: allowedRoot, registryPath: filepath.Join(home, ".wede", "workspaces.json")}
}

// SetRegistryPath selects the durable registry location. Intended for isolated
// manager instances; production uses ~/.wede/workspaces.json.
func (m *Manager) SetRegistryPath(path string) { m.mu.Lock(); m.registryPath = path; m.mu.Unlock() }

func (m *Manager) persistLocked(order []string, workspaces map[string]*Workspace) error {
	if m.registryErr != nil { return fmt.Errorf("workspace registry unavailable: %w", m.registryErr) }
	entries := make([]persistedWorkspace, 0, len(order)+len(m.unavailable))
	for _, id := range order {
		if ws := workspaces[id]; ws != nil && ws.Root() != "" {
			entries = append(entries, persistedWorkspace{ID: ws.ID, Name: ws.Name, Root: ws.Root(), Order: ws.order})
		}
	}
	entries = append(entries, m.unavailable...)
	sort.SliceStable(entries, func(i, j int) bool { return entries[i].Order < entries[j].Order })
	for i := range entries { entries[i].Order = i }
	data, err := json.MarshalIndent(entries, "", "  ")
	if err != nil { return err }
	if err := os.MkdirAll(filepath.Dir(m.registryPath), 0700); err != nil { return err }
	tmp, err := os.CreateTemp(filepath.Dir(m.registryPath), ".workspaces-*.tmp")
	if err != nil { return err }
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0600); err != nil { tmp.Close(); return err }
	if _, err := tmp.Write(data); err != nil { tmp.Close(); return err }
	if err := tmp.Sync(); err != nil { tmp.Close(); return err }
	if err := tmp.Close(); err != nil { return err }
	return os.Rename(tmpName, m.registryPath)
}

// Restore loads valid durable workspaces in their persisted order. Invalid or
// duplicate entries are skipped; the source file is kept intact on read/parse errors.
func (m *Manager) Restore() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	data, err := os.ReadFile(m.registryPath)
	if os.IsNotExist(err) { return nil }
	if err != nil { m.registryErr = err; return err }
	var entries []persistedWorkspace
	if err := json.Unmarshal(data, &entries); err != nil { m.registryErr = err; return err }
	// An empty restored registry must not erase the existing file; callers can
	// still register the boot workspace and subsequent mutations will persist it.
	for _, entry := range entries {
		if entry.Order >= m.nextOrder { m.nextOrder = entry.Order + 1 }
		if entry.ID == "" || m.workspaces[entry.ID] != nil { continue }
		root, err := folder.ValidateRoot(entry.Root, m.allowedRoot)
		if err != nil { m.unavailable = append(m.unavailable, entry); continue }
		duplicate := false
		for _, current := range m.workspaces { if current.Root() == root { duplicate = true; break } }
		if duplicate { m.unavailable = append(m.unavailable, entry); continue }
		if entry.Name == "" { entry.Name = filepath.Base(root) }
		m.workspaces[entry.ID] = &Workspace{ID: entry.ID, Name: entry.Name, order: entry.Order, ws: folder.New(root), frameAncestors: m.frameAncestors}
	}
	// Preserve order values while retaining any pre-existing registrations.
	ordered := append([]persistedWorkspace(nil), entries...)
	sort.SliceStable(ordered, func(i,j int) bool { return ordered[i].Order < ordered[j].Order })
	seen := make(map[string]bool)
	for _, entry := range ordered { if m.workspaces[entry.ID] != nil && !seen[entry.ID] { m.order = append(m.order, entry.ID); seen[entry.ID] = true } }
	for id := range m.workspaces { if !seen[id] { m.order = append(m.order,id) } }
	return nil
}

func newID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		// crypto/rand should never fail; fall back to a fixed-length marker so
		// callers still get a non-empty id rather than a panic.
		return "0000000000000000"
	}
	return hex.EncodeToString(b)
}

// register inserts r under the manager's lock.
func (m *Manager) commitLocked(order []string, workspaces map[string]*Workspace) error {
	oldNext := m.nextOrder
	oldOrders := make(map[*Workspace]int)
	for id, ws := range workspaces {
		if previous := m.workspaces[id]; previous == nil {
			oldOrders[ws] = ws.order
			ws.order = m.nextOrder
			m.nextOrder++
		}
	}
	ids := make(map[string]bool, len(workspaces))
	for id := range workspaces { ids[id] = true }
	previous := m.unavailable
	kept := make([]persistedWorkspace, 0, len(m.unavailable))
	for _, entry := range m.unavailable {
		ws := workspaces[entry.ID]
		if ws == nil || ws.Root() == "" { kept = append(kept, entry) }
	}
	m.unavailable = kept
	if err := m.persistLocked(order, workspaces); err != nil {
		m.unavailable = previous
		m.nextOrder = oldNext
		for ws, old := range oldOrders { ws.order = old }
		return err
	}
	m.workspaces, m.order = workspaces, order
	return nil
}

// Register adopts an existing folder.Manager as a workspace. Used to seed the
// default workspace from the boot workspace so the solo-user case works with no setup.
func (m *Manager) Register(name string, ws *folder.Manager) *Workspace {
	r, err := m.RegisterWithError(name, ws)
	if err != nil { log.Printf("workspace registration: %v", err) }
	return r
}

// RegisterWithError adopts a folder manager and reports durable registry errors.
func (m *Manager) RegisterWithError(name string, ws *folder.Manager) (*Workspace, error) {
	if name == "" {
		name = filepath.Base(ws.Current())
	}
	r := &Workspace{ID: "default", Name: name, ws: ws, frameAncestors: m.frameAncestors}
	m.mu.Lock()
	defer m.mu.Unlock()
	if r.Root() == "" && m.workspaces[r.ID] == nil {
		// Keep an unavailable persisted default intact when no launch folder was
		// supplied. This empty in-memory fallback is omitted from disk.
		for _, entry := range m.unavailable {
			if entry.ID == r.ID {
				r.order = m.nextOrder
				m.nextOrder++
				m.workspaces[r.ID] = r
				m.order = append(m.order, r.ID)
				return r, nil
			}
		}
	}
	if existing := m.workspaces[r.ID]; existing != nil {
		if existing.Root() == r.Root() || r.Root() == "" { return existing, nil }
		r.order = existing.order
		copyMap := make(map[string]*Workspace, len(m.workspaces))
		for id, current := range m.workspaces { copyMap[id] = current }
		copyMap[r.ID] = r
		if err := m.commitLocked(m.order, copyMap); err != nil { return nil, err }
		return r, nil
	}
	for _, current := range m.workspaces { if current.Root() == r.Root() { return current, nil } }
	copyMap := make(map[string]*Workspace, len(m.workspaces)+1)
	for id, current := range m.workspaces { copyMap[id] = current }
	copyMap[r.ID] = r
	order := append(append([]string(nil), m.order...), r.ID)
	if err := m.commitLocked(order, copyMap); err != nil { return nil, err }
	return r, nil
}

// Create opens a new workspace rooted at the given path. The path is expanded (~),
// absolutised, symlink-resolved, and validated against the manager's allowed root
// (rejecting $HOME, /, dotfile dirs, and traversal) before being adopted.
func (m *Manager) Create(name, root string) (*Workspace, error) {
	abs, err := folder.ValidateRoot(root, m.allowedRoot)
	if err != nil {
		return nil, err
	}
	ws := folder.New(abs)
	if !ws.HasWorkspace() {
		return nil, fmt.Errorf("invalid workspace path: %s", abs)
	}
	if name == "" {
		name = filepath.Base(abs)
	}
	r := &Workspace{ID: newID(), Name: name, ws: ws, frameAncestors: m.frameAncestors}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, current := range m.workspaces { if current.Root() == abs { return nil, fmt.Errorf("workspace already registered") } }
	copyMap := make(map[string]*Workspace, len(m.workspaces)+1); for id, current := range m.workspaces { copyMap[id] = current }; copyMap[r.ID] = r
	order := append(append([]string(nil), m.order...), r.ID)
	if err := m.commitLocked(order, copyMap); err != nil { return nil, err }
	return r, nil
}

// Get returns the workspace with the given id.
func (m *Manager) Get(id string) (*Workspace, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	r, ok := m.workspaces[id]
	return r, ok
}

// List returns workspaces in creation order.
func (m *Manager) List() []*Workspace {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*Workspace, 0, len(m.order))
	for _, id := range m.order {
		if r, ok := m.workspaces[id]; ok {
			out = append(out, r)
		}
	}
	return out
}

// Close removes a workspace from the manager and tears down its long-lived
// subsystems (currently the filewatcher; terminal/lsp join as they are scoped).
func (m *Manager) Close(id string) bool { return m.CloseWithError(id) == nil }

// CloseWithError distinguishes a missing workspace from a persistence failure.
func (m *Manager) CloseWithError(id string) error {
	m.mu.Lock()
	r, ok := m.workspaces[id]
	if !ok {
		m.mu.Unlock()
		return ErrWorkspaceNotFound
	}
	workspaces := make(map[string]*Workspace, len(m.workspaces)-1)
	for wid, ws := range m.workspaces { if wid != id { workspaces[wid] = ws } }
	order := make([]string, 0, len(m.order)-1)
	for _, oid := range m.order { if oid != id { order = append(order, oid) } }
	if err := m.commitLocked(order, workspaces); err != nil { m.mu.Unlock(); return err }
	m.mu.Unlock()

	// Tear down outside the manager lock so subsystem shutdown can't block other
	// workspace operations.
	r.shutdown()
	return nil
}
