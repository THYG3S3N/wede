//go:build !linux

package procutil

import "os/exec"

func Configure(*exec.Cmd) {}
func KillSession(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil { return nil }
	return cmd.Process.Kill()
}
