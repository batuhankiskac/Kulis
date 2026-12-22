package main

import (
	"net"
	"os/user"
	"runtime"
	"testing"
)

// Started without HOME (a system service, cron) the server must use the account's folder, not the current one.
func TestHomeDirWithoutHOME(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("HOME is not used on Windows")
	}
	u, err := user.Current()
	if err != nil || u.HomeDir == "" {
		t.Skip("the account has no home")
	}
	t.Setenv("HOME", "")
	if h := homeDir(); h != u.HomeDir {
		t.Fatalf("homeDir() = %q without HOME", h)
	}
}

// Windows words this error differently, so it is matched by code.
func TestAddrInUse(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	_, err = net.Listen("tcp", ln.Addr().String())
	if err == nil || !addrInUse(err) {
		t.Fatalf("addrInUse(%v) = false", err)
	}
}
