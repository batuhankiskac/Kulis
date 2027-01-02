package credentials

import (
	"encoding/binary"
	"strings"
	"unicode/utf16"
)

// The OpenCode Go key the user gave to Kulis itself, so that the live limits need no agent that stores one. Kulis only
// reads it; the user saves it with a tool of the system (see the README), so Kulis never has to ask for a secret.
const (
	// OpencodeGoItem names the entry in the macOS Keychain (service) and the Windows Credential Manager (target).
	OpencodeGoItem = "Kulis-OpenCodeGo"
	// OpencodeGoEnv wins over the system's store. It is the only way on Linux.
	OpencodeGoEnv = "KULIS_OPENCODE_GO_KEY"
)

// ReadOwnOpencodeGoKey is the key saved for Kulis, or nil. envKey is the value of OpencodeGoEnv. Never panics.
func ReadOwnOpencodeGoKey(o Options, envKey string) (tok *Token) {
	defer func() {
		if recover() != nil {
			tok = nil
		}
	}()
	if t := opencodeGoToken(envKey); t != nil {
		return t
	}
	switch o.platform() {
	case "darwin":
		run := o.Exec
		if run == nil {
			run = defaultExec
		}
		out, err := run(security, []string{"find-generic-password", "-s", OpencodeGoItem, "-w"}, readTimeoutMs, KeychainMaxBuffer)
		if err != nil {
			return nil
		}
		return opencodeGoToken(out)
	case "windows", "win32":
		read := o.ReadStored
		if read == nil {
			read = readStoredCredential
		}
		b, err := read(OpencodeGoItem)
		if err != nil {
			return nil
		}
		return opencodeGoToken(storedText(b))
	}
	return nil
}

func opencodeGoToken(key string) *Token {
	key = strings.TrimSpace(key)
	if len(key) < 8 || len(key) > 512 || !printableASCII.MatchString(key) {
		return nil
	}
	return &Token{Token: key}
}

// storedText decodes a Windows credential: cmdkey and the Control Panel save UTF-16LE, other tools plain bytes.
func storedText(b []byte) string {
	if len(b) < 2 || len(b)%2 != 0 || b[1] != 0 {
		return string(b)
	}
	u := make([]uint16, len(b)/2)
	for i := range u {
		u[i] = binary.LittleEndian.Uint16(b[2*i:])
	}
	return string(utf16.Decode(u))
}
