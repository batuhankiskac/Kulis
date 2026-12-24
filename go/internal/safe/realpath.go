package safe

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"kulis/internal/jsx"
)

const maxLinks = 255

var errTooManyLinks = errors.New("too many links")

// FollowLinks is the absolute p with every link on the way resolved; on Windows that includes junctions, which
// filepath.EvalSymlinks does not follow (it fails below one). When a part cannot be looked at (missing, a disk that is
// not there), what follows it is kept as written and err says why.
func FollowLinks(p string) (real string, err error) {
	sep := string(filepath.Separator)
	split := func(s string) []string {
		return strings.FieldsFunc(s, func(r rune) bool { return r < 0x80 && os.IsPathSeparator(uint8(r)) })
	}
	abs := resolve(p)
	vol := filepath.VolumeName(abs)
	cur, rest := vol+sep, split(abs[len(vol):])
	links := 0
	for len(rest) > 0 {
		name := rest[0]
		rest = rest[1:]
		switch name {
		case ".":
			continue
		case "..":
			cur = filepath.Dir(cur)
			continue
		}
		next := filepath.Join(cur, name)
		if err != nil {
			cur = next
			continue
		}
		fi, lerr := os.Lstat(next)
		if lerr != nil {
			cur, err = next, lerr
			continue
		}
		if !IsLink(fi) {
			cur = next
			continue
		}
		target, lerr := os.Readlink(next)
		if fi.Mode()&fs.ModeSymlink == 0 && (lerr != nil || volumeMount.MatchString(target)) {
			cur = next // a mounted volume or an unknown kind of folder: it has no other path
			continue
		}
		if links++; lerr == nil && links > maxLinks {
			lerr = errTooManyLinks
		}
		if lerr != nil {
			cur, err = next, lerr
			continue
		}
		if tv := filepath.VolumeName(target); tv != "" {
			cur, target = tv+sep, target[len(tv):]
		} else if jsx.IsAbs(target) {
			cur = filepath.VolumeName(cur) + sep
		}
		rest = append(split(target), rest...)
	}
	return cur, err
}

var volumeMount = regexp.MustCompile(`(?i)^\\\\\?\\Volume\{`)

// realpath is fs.realpathSync: absolute, links resolved; error when missing. As there, names keep the spelling they are
// given in: a home folder written in another case or as a short (8.3) name is not taken for a link.
func realpath(p string) (string, error) {
	if runtime.GOOS != "windows" {
		return evalSymlinks(p)
	}
	r, err := FollowLinks(p)
	if err != nil {
		return "", err
	}
	return r, nil
}

func evalSymlinks(p string) (string, error) {
	r, err := filepath.EvalSymlinks(p)
	if err != nil {
		return "", err
	}
	return filepath.Abs(r)
}

// CanonicalPath is realpath with, on Windows, every name as it is on disk (fs.promises.realpath).
func CanonicalPath(p string) (string, error) {
	r, err := realpath(p)
	if err != nil || runtime.GOOS != "windows" {
		return r, err
	}
	if c, err := evalSymlinks(r); err == nil {
		return c, nil
	}
	return r, nil // below a mounted volume EvalSymlinks fails
}

// RealSpelling is p as the system names it: links resolved and, on Windows, short names written out. A part that is not
// there is kept as written.
func RealSpelling(p string) string {
	r, err := FollowLinks(PlainPath(p))
	if err == nil && runtime.GOOS == "windows" {
		if c, err := CanonicalPath(r); err == nil {
			return c
		}
	}
	return r
}

var verbatimPath = regexp.MustCompile(`(?i)^[\\/]{2}[?.][\\/](?:(UNC)[\\/]|([a-z]:[\\/]))`)

// PlainPath takes the \\?\ prefix off a Windows path: some programs report their folder in that form.
func PlainPath(p string) string {
	m := verbatimPath.FindStringSubmatch(p)
	switch {
	case m == nil:
		return p
	case m[1] != "":
		return p[:2] + p[len(m[0]):]
	}
	return m[2] + p[len(m[0]):]
}

// IsLink reports a symbolic link or, on Windows, a junction (which Go calls irregular). fi is from Lstat.
func IsLink(fi os.FileInfo) bool {
	m := fi.Mode()
	return m&fs.ModeSymlink != 0 || m.Type() == fs.ModeIrregular && folderAttr(fi)
}

// IsRegular reports a plain file. Go calls a file of a cloud folder (OneDrive) on Windows irregular; for Node, and for
// every reader, it is a file like any other.
func IsRegular(fi os.FileInfo) bool { return regularOn(runtime.GOOS, fi.Mode(), folderAttr(fi)) }

func regularOn(goos string, m fs.FileMode, folder bool) bool {
	return m.IsRegular() || goos == "windows" && m.Type() == fs.ModeIrregular && !folder
}

// ReadShared is os.ReadFile through OpenShared.
func ReadShared(p string) ([]byte, error) {
	if runtime.GOOS != "windows" {
		return os.ReadFile(p)
	}
	f, err := OpenShared(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}
