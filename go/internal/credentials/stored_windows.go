package credentials

import (
	"errors"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	advapi32  = windows.NewLazySystemDLL("advapi32.dll")
	credReadW = advapi32.NewProc("CredReadW")
	credFree  = advapi32.NewProc("CredFree")
)

const credTypeGeneric = 1

// credentialW is CREDENTIALW of wincred.h.
type credentialW struct {
	flags, typ         uint32
	targetName         *uint16
	comment            *uint16
	lastWritten        windows.Filetime
	credentialBlobSize uint32
	credentialBlob     *byte
	persist            uint32
	attributeCount     uint32
	attributes         uintptr
	targetAlias        *uint16
	userName           *uint16
}

// readStoredCredential reads one generic credential of the Windows Credential Manager by its exact name.
func readStoredCredential(target string) ([]byte, error) {
	name, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return nil, err
	}
	var c *credentialW
	if ok, _, err := credReadW.Call(uintptr(unsafe.Pointer(name)), credTypeGeneric, 0, uintptr(unsafe.Pointer(&c))); ok == 0 {
		return nil, err
	}
	defer credFree.Call(uintptr(unsafe.Pointer(c)))
	if c.credentialBlob == nil || c.credentialBlobSize == 0 || c.credentialBlobSize > MaxFileBytes {
		return nil, errors.New("no usable credential")
	}
	return append([]byte(nil), unsafe.Slice(c.credentialBlob, c.credentialBlobSize)...), nil
}
