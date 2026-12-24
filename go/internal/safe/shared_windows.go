//go:build windows

package safe

import (
	"errors"
	"os"
	"sort"
	"syscall"
)

// OpenShared opens a file or folder read-only and lets other programs rename or delete it while it is open here, as
// Node does. os.Open and os.ReadDir leave FILE_SHARE_DELETE out, so a rename by the user or an agent fails meanwhile.
func OpenShared(path string) (*os.File, error) {
	if name, err := syscall.UTF16PtrFromString(path); err == nil && path != "" {
		h, err := syscall.CreateFile(name, syscall.GENERIC_READ,
			syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE, nil,
			syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL|syscall.FILE_FLAG_BACKUP_SEMANTICS, 0)
		if err == nil {
			return os.NewFile(uintptr(h), path), nil
		}
	}
	return os.Open(path) // over-long paths, and the usual error values
}

// OpenNoFollow is OpenShared for a file that must not be a link. There is no O_NOFOLLOW here: Lstat checks it first.
func OpenNoFollow(path string) (*os.File, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if IsLink(st) {
		return nil, errors.New("link refused")
	}
	return OpenShared(path)
}

// folderAttr reports the folder attribute, which Mode leaves out for a junction.
func folderAttr(fi os.FileInfo) bool {
	d, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	return ok && d.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY != 0
}

// ReadDir is os.ReadDir (name order) through OpenShared.
func ReadDir(path string) ([]os.DirEntry, error) {
	f, err := OpenShared(path)
	if err != nil {
		return nil, err
	}
	ents, err := f.ReadDir(-1)
	f.Close()
	if err != nil && len(ents) == 0 {
		return os.ReadDir(path) // not a folder: the usual error value
	}
	sort.Slice(ents, func(i, j int) bool { return ents[i].Name() < ents[j].Name() })
	return ents, err
}
