//go:build !windows

package credentials

import "errors"

func readStoredCredential(string) ([]byte, error) {
	return nil, errors.New("no credential store on this system")
}
