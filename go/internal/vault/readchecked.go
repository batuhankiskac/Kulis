package vault

import (
	"io"

	"kulis/internal/safe"
)

// readChecked opens p without following a final symlink and without blocking (a FIFO swapped in after the check
// must not hang the reader), then reads it only if it is still the regular file the check saw and fits the cap.
func readChecked(p string, want FileInfo, maxBytes int64) ([]byte, error) {
	f, err := safe.OpenNoFollow(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	dev, ino, _ := fileID(fi)
	if !regular(fi.Mode()) || (want.HasID && (ino != want.Ino || dev != want.Dev)) {
		return nil, errNotRegular
	}
	if fi.Size() > maxBytes {
		return nil, errTooLarge
	}
	return readAll(f, fi.Size())
}

// readAll reads exactly size bytes. A shorter result is an error: a note without its first lines looks public.
func readAll(r io.Reader, size int64) ([]byte, error) {
	b := make([]byte, size)
	n, err := io.ReadFull(r, b)
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	return b[:n], err
}
