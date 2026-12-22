package vault

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"

	"kulis/internal/safe"
)

// FileInfo is the stat subset the vault reads.
type FileInfo struct {
	IsFile, IsDir, IsSymlink bool
	Size                     int64
	MtimeMs                  float64
	BirthMs                  float64 // 0 when the filesystem has none
	CtimeNs                  int64   // 0 when the platform has none
	Dev, Ino                 uint64
	HasID                    bool // Dev/Ino are meaningful
}

// DirEntry is one readdir entry with its type.
type DirEntry struct {
	Name                     string
	IsDir, IsFile, IsSymlink bool
}

// FS is the read-only filesystem subset createVault uses (readFile, readdir, stat, lstat, realpath). The real
// vault uses OSFS; the demo vault an in-memory implementation. Errors are opaque: any error is "unreadable". ReadDir
// may return the entries it got together with an error.
type FS interface {
	ReadFile(p string) ([]byte, error)
	ReadDir(p string) ([]DirEntry, error)
	Stat(p string) (FileInfo, error)
	Lstat(p string) (FileInfo, error)
	Realpath(p string) (string, error)
}

// CheckedReader is optional: an FS that can read exactly the file a check found (no symlink following, no
// blocking on a FIFO, same device/inode, size under the cap). Without it the vault falls back to ReadFile.
type CheckedReader interface {
	ReadChecked(p string, want FileInfo, maxBytes int64) ([]byte, error)
}

// OSFS is the real filesystem.
type OSFS struct{}

func (OSFS) ReadFile(p string) ([]byte, error) { return os.ReadFile(p) }

func (OSFS) ReadDir(p string) ([]DirEntry, error) {
	ents, err := safe.ReadDir(p)
	out := make([]DirEntry, 0, len(ents))
	for _, e := range ents {
		t := e.Type()
		out = append(out, DirEntry{Name: e.Name(), IsDir: t.IsDir(), IsFile: regular(t), IsSymlink: t&fs.ModeSymlink != 0})
	}
	return out, err
}

// regular reports a plain file. On Windows a cloud file (OneDrive) is a reparse point, which Go marks irregular.
func regular(m fs.FileMode) bool { return regularOn(runtime.GOOS, m) }

func regularOn(goos string, m fs.FileMode) bool {
	return m.IsRegular() || goos == "windows" && m.Type() == fs.ModeIrregular
}

func infoOf(p string, fi os.FileInfo) FileInfo {
	m := fi.Mode()
	st := FileInfo{IsFile: regular(m), IsDir: m.IsDir(), IsSymlink: m&fs.ModeSymlink != 0, Size: fi.Size(), MtimeMs: safe.MtimeMs(fi)}
	st.Dev, st.Ino, st.HasID = fileID(fi)
	st.CtimeNs = ctimeNs(fi)
	if st.IsFile {
		st.BirthMs = safe.BirthtimeMs(p)
	}
	return st
}

func (OSFS) Stat(p string) (FileInfo, error) {
	fi, err := os.Stat(p)
	if err != nil {
		return FileInfo{}, err
	}
	return infoOf(p, fi), nil
}

func (OSFS) Lstat(p string) (FileInfo, error) {
	fi, err := os.Lstat(p)
	if err != nil {
		return FileInfo{}, err
	}
	return infoOf(p, fi), nil
}

func (OSFS) Realpath(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(abs)
}

func (OSFS) ReadChecked(p string, want FileInfo, maxBytes int64) ([]byte, error) {
	return readChecked(p, want, maxBytes)
}

var errNotRegular = errors.New("not the checked regular file")
var errTooLarge = errors.New("too large")
