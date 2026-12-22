//go:build !unix

package project

import (
	"os"

	"kulis/internal/safe"
)

// openGit: no FIFOs at file paths and no O_NOFOLLOW on this platform; the guard's lstat refuses links. Shared, so that
// git can replace HEAD (a rename over it) while it is read here.
func openGit(p string) (*os.File, error) { return safe.OpenShared(p) }
