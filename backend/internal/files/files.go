package files

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
)

type WorkspaceProvider interface {
	Current() string
}

type Handler struct {
	ws WorkspaceProvider
}

func New(ws WorkspaceProvider) *Handler {
	return &Handler{ws: ws}
}

// treeSkipDirs are directories excluded from the Quick Open file index.
var treeSkipDirs = map[string]bool{
	".git": true, "node_modules": true, "dist": true, "build": true,
	".next": true, "vendor": true, ".cache": true, "target": true,
}

const treeMaxFiles = 10000

const maxUploadSize int64 = 100 * 1024 * 1024

var (
	errNotRegularFile      = errors.New("path is not a regular file")
	errCannotCopySpecial   = errors.New("cannot copy special files")
)

// Tree returns a flat, sorted list of file paths (relative to the workspace root,
// slash-separated) for the Quick Open finder. Directory noise (.git, node_modules,
// hidden dirs, …) is skipped and the count is capped to stay responsive on large
// repos.
func (h *Handler) Tree(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if !h.checkWorkspace(w) {
		return
	}
	root := h.workspace()

	files := make([]string, 0, 256)
	truncated := false
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			name := d.Name()
			if p != root && (treeSkipDirs[name] || strings.HasPrefix(name, ".")) {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Name() == ".DS_Store" {
			return nil
		}
		rel, relErr := filepath.Rel(root, p)
		if relErr != nil {
			return nil
		}
		files = append(files, filepath.ToSlash(rel))
		if len(files) >= treeMaxFiles {
			truncated = true
			return filepath.SkipAll
		}
		return nil
	})

	sort.Strings(files)
	json.NewEncoder(w).Encode(map[string]any{"files": files, "truncated": truncated})
}

type FileEntry struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size,omitempty"`
}

func (h *Handler) workspace() string {
	return h.ws.Current()
}

func (h *Handler) checkWorkspace(w http.ResponseWriter) bool {
	if h.workspace() == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "no workspace open"})
		return false
	}
	return true
}

func (h *Handler) safePath(reqPath string) (string, bool) {
	ws := h.workspace()
	if ws == "" {
		return "", false
	}
	if reqPath == "" || reqPath == "/" || reqPath == "." {
		return ws, true
	}
	// filepath.Join calls filepath.Clean internally, which resolves all ".."
	// sequences. We must NOT call Clean separately before Join because
	// Clean("../../etc/passwd") == "../../etc/passwd" (still has ".."), and
	// Join correctly collapses it: Join("/ws", "../../etc/passwd") == "/etc/passwd".
	full := filepath.Join(ws, reqPath)
	// Guard against prefix-collision attacks: if the workspace is "/tmp/ws",
	// a plain HasPrefix check would permit "/tmp/ws2/evil" because "/tmp/ws2"
	// starts with "/tmp/ws". Enforce the separator so we only allow exact
	// workspace root or files strictly inside it.
	wsWithSep := ws + string(filepath.Separator)
	if full != ws && !strings.HasPrefix(full, wsWithSep) {
		return "", false
	}
	// Symlink guard: the lexical check above can be defeated by a symlink that
	// lives inside the workspace but points outside it. Resolve symlinks and
	// confirm the real target still falls within the workspace, so a viewer/editor
	// can't read or overwrite files outside the project via a planted symlink.
	if !withinWorkspaceReal(ws, full) {
		return "", false
	}
	return full, true
}

// withinWorkspaceReal reports whether full, after symlink resolution, stays inside
// ws. Because the target may not exist yet (create/write), it walks up to the
// deepest existing ancestor, resolves that, and re-appends the remaining segments.
func withinWorkspaceReal(ws, full string) bool {
	wsReal, err := filepath.EvalSymlinks(ws)
	if err != nil {
		wsReal = filepath.Clean(ws)
	}
	cur := full
	tail := ""
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			target := resolved
			if tail != "" {
				target = filepath.Join(resolved, tail)
			}
			return target == wsReal || strings.HasPrefix(target, wsReal+string(filepath.Separator))
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			// Reached the filesystem root without resolving; the lexical check stands.
			return true
		}
		tail = filepath.Join(filepath.Base(cur), tail)
		cur = parent
	}
}

func (h *Handler) List(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if !h.checkWorkspace(w) {
		return
	}

	reqPath := r.URL.Query().Get("path")
	full, ok := h.safePath(reqPath)
	if !ok {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "path outside workspace"})
		return
	}

	entries, err := os.ReadDir(full)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	result := make([]FileEntry, 0, len(entries))
	for _, e := range entries {
		name := e.Name()
		if name == ".git" || name == "node_modules" || name == ".DS_Store" {
			continue
		}
		info, _ := e.Info()
		relPath := filepath.Join(reqPath, name)
		fe := FileEntry{
			Name:  name,
			Path:  relPath,
			IsDir: e.IsDir(),
		}
		if info != nil && !e.IsDir() {
			fe.Size = info.Size()
		}
		result = append(result, fe)
	}

	sort.Slice(result, func(i, j int) bool {
		if result[i].IsDir != result[j].IsDir {
			return result[i].IsDir
		}
		return strings.ToLower(result[i].Name) < strings.ToLower(result[j].Name)
	})

	json.NewEncoder(w).Encode(result)
}

func (h *Handler) Read(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if !h.checkWorkspace(w) {
		return
	}

	reqPath := r.URL.Query().Get("path")
	full, ok := h.safePath(reqPath)
	if !ok {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "path outside workspace"})
		return
	}

	info, err := os.Stat(full)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": "file not found"})
		return
	}

	if info.Size() > 10*1024*1024 {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		json.NewEncoder(w).Encode(map[string]string{"error": "file too large (>10MB)"})
		return
	}

	// Determine file type by extension.
	ext := strings.ToLower(filepath.Ext(info.Name()))
	imageMimes := map[string]string{
		".png":  "image/png",
		".jpg":  "image/jpeg",
		".jpeg": "image/jpeg",
		".gif":  "image/gif",
		".svg":  "image/svg+xml",
		".webp": "image/webp",
	}

	if mime, isImage := imageMimes[ext]; isImage {
		data, err := os.ReadFile(full)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
		encoded := base64.StdEncoding.EncodeToString(data)
		dataURL := "data:" + mime + ";base64," + encoded
		json.NewEncoder(w).Encode(map[string]any{
			"path":     reqPath,
			"content":  "",
			"fileType": "image",
			"dataUrl":  dataURL,
		})
		return
	}

	data, err := os.ReadFile(full)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	// Binary probe: if > 0.5% of first 512 bytes are null, treat as binary.
	probe := data
	if len(probe) > 512 {
		probe = probe[:512]
	}
	nullCount := 0
	for _, b := range probe {
		if b == 0 {
			nullCount++
		}
	}
	if len(probe) > 0 && nullCount*200 > len(probe) {
		json.NewEncoder(w).Encode(map[string]any{
			"path":     reqPath,
			"content":  "",
			"fileType": "binary",
			"size":     info.Size(),
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]string{
		"path":    reqPath,
		"content": string(data),
	})
}

// Upload writes one regular multipart file into a workspace-relative directory.
func (h *Handler) Upload(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if !h.checkWorkspace(w) {
		return
	}
	// Leave bounded room for multipart headers and the destination field.
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadSize+(1<<20))
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			json.NewEncoder(w).Encode(map[string]string{"error": "upload exceeds 100 MB"})
		} else {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]string{"error": "invalid multipart form"})
		}
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}
	if r.MultipartForm == nil || len(r.MultipartForm.File["file"]) != 1 {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "exactly one file is required"})
		return
	}

	destDir, ok := h.safePath(r.FormValue("path"))
	if !ok {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "path outside workspace"})
		return
	}
	dirInfo, err := os.Stat(destDir)
	if err != nil || !dirInfo.IsDir() {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": "destination directory not found"})
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "file is required"})
		return
	}
	defer file.Close()
	filename := header.Filename
	if filename == "" || strings.ContainsAny(filename, `/\\`) || filename == "." || filename == ".." {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "upload must be a single file"})
		return
	}
	dest, ok := h.safePath(filepath.Join(r.FormValue("path"), filename))
	if !ok {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "path outside workspace"})
		return
	}
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			w.WriteHeader(http.StatusConflict)
			json.NewEncoder(w).Encode(map[string]string{"error": "file already exists"})
		} else {
			w.WriteHeader(http.StatusInternalServerError)
			json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		}
		return
	}
	written, copyErr := io.Copy(out, io.LimitReader(file, maxUploadSize+1))
	closeErr := out.Close()
	if copyErr != nil || closeErr != nil || written > maxUploadSize {
		_ = os.Remove(dest)
		if written > maxUploadSize {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			json.NewEncoder(w).Encode(map[string]string{"error": "upload exceeds 100 MB"})
			return
		}
		if copyErr == nil {
			copyErr = closeErr
		}
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": copyErr.Error()})
		return
	}
	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

// Download streams one workspace file as an attachment.
func (h *Handler) Download(w http.ResponseWriter, r *http.Request) {
	if !h.checkWorkspace(w) {
		return
	}
	full, ok := h.safePath(r.URL.Query().Get("path"))
	if !ok {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "path outside workspace"})
		return
	}
	file, err := os.Open(full)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": "file not found"})
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "path is not a regular file"})
		return
	}
	if disposition := mime.FormatMediaType("attachment", map[string]string{"filename": info.Name()}); disposition != "" {
		w.Header().Set("Content-Disposition", disposition)
	}
	http.ServeContent(w, r, info.Name(), info.ModTime(), file)
}

func (h *Handler) Write(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if !h.checkWorkspace(w) {
		return
	}

	var body struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 10*1024*1024)).Decode(&body); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "invalid request"})
		return
	}

	full, ok := h.safePath(body.Path)
	if !ok {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "path outside workspace"})
		return
	}

	info, err := os.Stat(full)
	if errors.Is(err, os.ErrNotExist) {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": "file not found"})
		return
	}
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	if !info.Mode().IsRegular() {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "path is not a regular file"})
		return
	}
	f, err := os.OpenFile(full, os.O_WRONLY, 0)
	if errors.Is(err, os.ErrNotExist) {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": "file not found"})
		return
	}
	if err == nil {
		var current os.FileInfo
		current, err = f.Stat()
		if err == nil && !current.Mode().IsRegular() {
			err = errNotRegularFile
		}
		if err == nil {
			err = f.Truncate(0)
		}
		if err == nil {
			_, err = io.Copy(f, strings.NewReader(body.Content))
		}
		closeErr := f.Close()
		if err == nil {
			err = closeErr
		}
	}
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			w.WriteHeader(http.StatusNotFound)
		} else if errors.Is(err, errNotRegularFile) {
			w.WriteHeader(http.StatusBadRequest)
		} else {
			w.WriteHeader(http.StatusInternalServerError)
		}
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

func (h *Handler) Create(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if !h.checkWorkspace(w) {
		return
	}

	var body struct {
		Path  string `json:"path"`
		IsDir bool   `json:"isDir"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "invalid request"})
		return
	}

	full, ok := h.safePath(body.Path)
	if !ok {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "path outside workspace"})
		return
	}

	parent := filepath.Dir(full)
	parentInfo, err := os.Stat(parent)
	if errors.Is(err, os.ErrNotExist) {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": "destination directory not found"})
		return
	}
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	if !parentInfo.IsDir() {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "destination parent is not a directory"})
		return
	}

	if body.IsDir {
		err = os.Mkdir(full, 0755)
	} else {
		var file *os.File
		file, err = os.OpenFile(full, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
		if err == nil {
			err = file.Close()
		}
	}

	if err != nil {
		if errors.Is(err, os.ErrExist) {
			w.WriteHeader(http.StatusConflict)
			json.NewEncoder(w).Encode(map[string]string{"error": "file already exists"})
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

func (h *Handler) Delete(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if !h.checkWorkspace(w) {
		return
	}

	reqPath := r.URL.Query().Get("path")
	full, ok := h.safePath(reqPath)
	if !ok {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "path outside workspace"})
		return
	}

	if full == h.workspace() {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "cannot delete workspace root"})
		return
	}

	if err := os.RemoveAll(full); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

// Copy recursively copies src to dst (both are workspace-relative paths).
// For files, it copies the file contents. For directories it walks the tree
// and recreates the structure under dst.
func (h *Handler) Copy(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if !h.checkWorkspace(w) {
		return
	}

	var body struct {
		Src string `json:"src"`
		Dst string `json:"dst"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "invalid request"})
		return
	}

	srcFull, ok1 := h.safePath(body.Src)
	dstFull, ok2 := h.safePath(body.Dst)
	if !ok1 || !ok2 {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "path outside workspace"})
		return
	}

	srcInfo, err := os.Stat(srcFull)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": "source not found"})
		return
	}
	if srcFull == dstFull || (srcInfo.IsDir() && strings.HasPrefix(dstFull, srcFull+string(filepath.Separator))) {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "cannot copy a directory into itself"})
		return
	}
	if _, err := os.Lstat(dstFull); err == nil {
		w.WriteHeader(http.StatusConflict)
		json.NewEncoder(w).Encode(map[string]string{"error": "destination already exists"})
		return
	} else if !errors.Is(err, os.ErrNotExist) {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	if err := copyRecursive(srcFull, dstFull, srcInfo); err != nil {
		if errors.Is(err, os.ErrExist) {
			w.WriteHeader(http.StatusConflict)
		} else if errors.Is(err, errCannotCopySpecial) {
			w.WriteHeader(http.StatusBadRequest)
		} else {
			w.WriteHeader(http.StatusInternalServerError)
		}
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

// copyRecursive copies src to dst. srcInfo is the result of os.Stat(src).
func copyRecursive(src, dst string, srcInfo os.FileInfo) error {
	linkInfo, err := os.Lstat(src)
	if err != nil {
		return err
	}
	if linkInfo.Mode()&os.ModeSymlink != 0 {
		return errors.New("cannot copy symbolic links")
	}
	if srcInfo.IsDir() {
		if err := os.Mkdir(dst, srcInfo.Mode()); err != nil {
			return err
		}
		complete := false
		defer func() {
			if !complete {
				_ = os.RemoveAll(dst)
			}
		}()
		entries, err := os.ReadDir(src)
		if err != nil {
			return err
		}
		for _, e := range entries {
			childSrc := filepath.Join(src, e.Name())
			childDst := filepath.Join(dst, e.Name())
			info, err := e.Info()
			if err != nil {
				return err
			}
			if err := copyRecursive(childSrc, childDst, info); err != nil {
				return err
			}
		}
		complete = true
		return nil
	}
	if !srcInfo.Mode().IsRegular() {
		return errCannotCopySpecial
	}
	// Regular file
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, srcInfo.Mode())
	if err != nil {
		return err
	}
	complete := false
	defer func() {
		if !complete {
			_ = os.Remove(dst)
		}
	}()
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	complete = true
	return nil
}

func (h *Handler) Rename(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if !h.checkWorkspace(w) {
		return
	}

	var body struct {
		OldPath string `json:"oldPath"`
		NewPath string `json:"newPath"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "invalid request"})
		return
	}

	oldFull, ok1 := h.safePath(body.OldPath)
	newFull, ok2 := h.safePath(body.NewPath)
	if !ok1 || !ok2 {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "path outside workspace"})
		return
	}
	oldInfo, sourceErr := os.Lstat(oldFull)
	if oldFull == h.workspace() {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "cannot rename workspace root"})
		return
	}
	if sourceErr != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": "source not found"})
		return
	}
	if newFull == oldFull || (oldInfo.IsDir() && strings.HasPrefix(newFull, oldFull+string(filepath.Separator))) {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "cannot move a directory into itself"})
		return
	}
	if _, err := os.Lstat(newFull); err == nil {
		w.WriteHeader(http.StatusConflict)
		json.NewEncoder(w).Encode(map[string]string{"error": "destination already exists"})
		return
	} else if !errors.Is(err, os.ErrNotExist) {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	dir := filepath.Dir(newFull)
	dirInfo, err := os.Stat(dir)
	if errors.Is(err, os.ErrNotExist) {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": "destination directory not found"})
		return
	}
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	if !dirInfo.IsDir() {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "destination parent is not a directory"})
		return
	}

	if err := renameNoReplace(oldFull, newFull); err != nil {
		if errors.Is(err, os.ErrExist) || errors.Is(err, syscall.ENOTEMPTY) {
			w.WriteHeader(http.StatusConflict)
		} else {
			w.WriteHeader(http.StatusInternalServerError)
		}
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}
