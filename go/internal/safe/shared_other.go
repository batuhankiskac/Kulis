//go:build !windows

package safe

import "os"

// folderAttr is meaningful on Windows only.
func folderAttr(os.FileInfo) bool { return false }

// OpenShared is os.Open: only Windows locks an open file against renames.
func OpenShared(path string) (*os.File, error) { return os.Open(path) }

// ReadDir is os.ReadDir: only Windows locks an open folder against renames.
func ReadDir(path string) ([]os.DirEntry, error) { return os.ReadDir(path) }
