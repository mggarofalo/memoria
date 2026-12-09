//go:build windows

package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
	"testing"

	"golang.org/x/sys/windows/registry"
)

// The usual way of updating PATH expands its value first, which permanently turns
// every %VAR% entry into a fixed path and changes the type to REG_SZ. This runs on
// a private key of its own and never writes the real user environment.
func TestInstallPs1KeepsUnexpandedPathEntries(t *testing.T) {
	keyName, key := privateEnvironmentKey(t)
	const original = `%SystemRoot%\memoria-test;C:\memoria-test-dir;`
	if err := key.SetExpandStringValue("Path", original); err != nil {
		t.Fatal(err)
	}

	good, sums := goodPsFixture(t)
	dir := t.TempDir()
	r := runInstallPsIn(t, good, sums, dir, "-Version", "v1.2.3", "-EnvironmentKey", keyName)
	if r.err != nil {
		t.Fatalf("%v: %s", r.err, r.output)
	}
	assertPathValue(t, key, original+dir)

	// Installing again adds nothing.
	r = runInstallPsIn(t, good, sums, dir, "-Version", "v1.2.3", "-EnvironmentKey", keyName)
	if r.err != nil {
		t.Fatalf("%v: %s", r.err, r.output)
	}
	assertPathValue(t, key, original+dir)
}

func TestInstallPs1FailsOnAMissingEnvironmentKey(t *testing.T) {
	keyName := "Software\\memoria-test-" + randomHex(t)
	good, sums := goodPsFixture(t)
	r := runInstallPsIn(t, good, sums, t.TempDir(), "-Version", "v1.2.3", "-EnvironmentKey", keyName)
	if r.err == nil || !strings.Contains(r.output, "No registry key") {
		t.Fatalf("want a missing key error, got %v: %s", r.err, r.output)
	}
	if key, err := registry.OpenKey(registry.CURRENT_USER, keyName, registry.QUERY_VALUE); err == nil {
		_ = key.Close()
		_ = registry.DeleteKey(registry.CURRENT_USER, keyName)
		t.Fatal("the installer created the missing key")
	} else if !errors.Is(err, registry.ErrNotExist) {
		t.Fatal(err)
	}
}

// privateEnvironmentKey makes HKCU\Software\memoria-test-<random>, a single level
// so DeleteKey removes it, and deletes it when the test ends.
func privateEnvironmentKey(t *testing.T) (string, registry.Key) {
	t.Helper()
	name := "Software\\memoria-test-" + randomHex(t)
	key, existed, err := registry.CreateKey(registry.CURRENT_USER, name, registry.SET_VALUE|registry.QUERY_VALUE)
	if err != nil {
		t.Fatal(err)
	}
	if existed {
		_ = key.Close()
		t.Fatalf("HKCU\\%s already exists", name)
	}
	t.Cleanup(func() {
		if err := key.Close(); err != nil {
			t.Errorf("closing HKCU\\%s: %v", name, err)
		}
		if err := registry.DeleteKey(registry.CURRENT_USER, name); err != nil {
			t.Errorf("deleting HKCU\\%s: %v", name, err)
		}
	})
	return name, key
}

func randomHex(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func assertPathValue(t *testing.T, key registry.Key, want string) {
	t.Helper()
	// GetStringValue returns the stored text, with %VAR% intact.
	got, kind, err := key.GetStringValue("Path")
	if err != nil {
		t.Fatal(err)
	}
	if kind != registry.EXPAND_SZ {
		t.Fatalf("type = %d, want REG_EXPAND_SZ", kind)
	}
	if !strings.EqualFold(got, want) {
		t.Fatalf("value = %q, want %q", got, want)
	}
}
