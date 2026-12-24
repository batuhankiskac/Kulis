package safe

import (
	"bytes"
	"errors"
	"io"
	"io/fs"
	"os"
	"time"
)

var (
	// ErrNotRegular: a folder, device, FIFO, or a link where none is allowed.
	ErrNotRegular = errors.New("not a regular file")
	// ErrTooLarge: the file is over the caller's size limit.
	ErrTooLarge = errors.New("file too large")

	errVanished = errors.New("file disappeared while it was read")
)

// readRegular reads a regular file of at most max bytes. Type and size are checked on the open handle, so a file
// swapped in after an earlier check cannot get past them.
func readRegular(open func(string) (*os.File, error), p string, max int64) ([]byte, error) {
	f, err := open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !IsRegular(st) {
		return nil, ErrNotRegular
	}
	if st.Size() > max {
		return nil, ErrTooLarge
	}
	b, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > max {
		return nil, ErrTooLarge
	}
	return b, nil
}

// ReadNoFollow reads a regular file of at most max bytes through OpenNoFollow.
func ReadNoFollow(p string, max int64) ([]byte, error) { return readRegular(OpenNoFollow, p, max) }

// ReadSharedMax reads a regular file of at most max bytes through OpenShared.
func ReadSharedMax(p string, max int64) ([]byte, error) { return readRegular(OpenShared, p, max) }

// ReadConfigFile reads one of the files the user edits in KulisStateDir: a regular file of at most max bytes, without
// a UTF-8 BOM. followLink says whether p may be a symbolic link. Only a file that is not there gives fs.ErrNotExist.
func ReadConfigFile(p string, max int64, followLink bool) ([]byte, error) {
	stat, open := os.Lstat, OpenNoFollow
	if followLink {
		stat, open = os.Stat, OpenShared
	}
	st, err := stat(p)
	if err != nil {
		return nil, err
	}
	if !IsRegular(st) {
		return nil, ErrNotRegular
	}
	if st.Size() > max {
		return nil, ErrTooLarge
	}
	b, err := readRegular(open, p, max)
	for try := 1; err != nil && try < 5; try++ {
		time.Sleep(200 * time.Millisecond) // on Windows another program can hold the file for a moment
		b, err = readRegular(open, p, max)
	}
	if errors.Is(err, fs.ErrNotExist) {
		return nil, errVanished // it was there: not the same as a file the user never wrote
	}
	return bytes.TrimPrefix(b, []byte("\uFEFF")), err
}
