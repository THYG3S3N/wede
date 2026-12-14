//go:build linux

package procutil

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Configure gives non-PTY children a private session, making their session ID
// an unambiguous owner key for workspace cleanup.
func Configure(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

// KillSession signals only live processes whose Linux session ID is the owned
// command PID. It also catches children that changed process groups.
func KillSession(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil { return nil }
	sid := cmd.Process.Pid
	var first error
	for attempt := 0; attempt < 30; attempt++ {
		entries, err := os.ReadDir("/proc")
		if err != nil { return err }
		found := false
		for _, entry := range entries {
			pid, err := strconv.Atoi(entry.Name())
			if err != nil { continue }
			data, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "stat"))
			if err != nil { continue }
			close := strings.LastIndexByte(string(data), ')')
			if close < 0 { continue }
			fields := strings.Fields(string(data[close+1:]))
			// Remainder begins at field 3 (state): session is field 6.
			if len(fields) < 4 || fields[0] == "Z" { continue }
			processSession, err := strconv.Atoi(fields[3])
			if err != nil || processSession != sid { continue }
			found = true
			if err := syscall.Kill(pid, syscall.SIGKILL); err != nil && err != syscall.ESRCH && first == nil {
				first = fmt.Errorf("kill workspace process %d: %w", pid, err)
			}
		}
		if !found { return first }
		if attempt == 29 && first == nil { first = fmt.Errorf("workspace process session %d still has live processes", sid) }
		time.Sleep(10 * time.Millisecond)
	}
	return first
}
