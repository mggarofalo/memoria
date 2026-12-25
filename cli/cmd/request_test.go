package cmd

import (
	"encoding/json"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/mggarofalo/memoria/cli/internal/api"
)

// Every request body field is nullable, and what an unset one sends depends on its tag (see request.go). Run with
// only what each command needs, every builder must leave an optional field out and send a required one as null:
// left unspecified, a required field would send false, 0 or "", which the server reads as a choice.
func TestRequestBuildersLeaveNoFieldUnspecified(t *testing.T) {
	for name, tc := range map[string]struct {
		run  func(t *testing.T) string
		body any
		set  []string
	}{
		"grep": {func(t *testing.T) string {
			return sentBody(t, jsonReply(grepBody(twoMatches(), "")), "grep", "x")
		}, api.GrepRequest{}, []string{"pattern"}},
		"multi-get": {func(t *testing.T) string {
			return sentBody(t, jsonReply(`{"docs":[`+documentBody()+`],"skipped":[],"errors":[]}`), "multi-get", "a")
		}, api.MultiGetRequest{}, []string{"ids"}},
		"multi-get by pattern": {func(t *testing.T) string {
			return sentBody(t, jsonReply(`{"docs":[`+documentBody()+`],"skipped":[],"errors":[]}`), "multi-get", "--pattern", "c/*.md")
		}, api.MultiGetRequest{}, []string{"pattern"}},
		"reindex": {func(t *testing.T) string {
			h, fake := opsServer(t)
			runOK(t, h, "reindex")
			return fake.bodies[0]
		}, api.ReindexRequest{}, []string{"embed"}},
		"keys create": {func(t *testing.T) string {
			return sentBody(t, replyStatus(201, issuedBody(newKeyID)), "keys", "create", "--label", "laptop", "--scope", "read")
		}, api.CreateApiKeyRequest{}, []string{"label", "scopes"}},
		"sources sync": {func(t *testing.T) string {
			f := newSourceFixture(t, nil)
			if code := f.h.run("sources", "sync", "--apply"); code != 0 {
				t.Fatalf("code = %d, stderr = %q", code, f.h.stderr.String())
			}
			return f.api.bodies[0]
		}, api.DocumentIngestRequest{}, []string{"collection", "source", "sourceId", "title", "body", "updated"}},
	} {
		t.Run(name, func(t *testing.T) {
			assertUnsetFields(t, tc.run(t), reflect.TypeOf(tc.body), tc.set)
		})
	}
}

func sentBody(t *testing.T, reply http.HandlerFunc, args ...string) string {
	t.Helper()
	fake := newFakeAPI(t, reply)
	h := newHarness(t)
	h.login(fake.URL)
	if code := h.run(args...); code != 0 {
		t.Fatalf("code = %d, stderr = %q", code, h.stderr.String())
	}
	return fake.bodies[0]
}

func assertUnsetFields(t *testing.T, body string, shape reflect.Type, set []string) {
	t.Helper()
	var sent map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &sent); err != nil {
		t.Fatal(err)
	}
	for i := range shape.NumField() {
		tag := strings.Split(shape.Field(i).Tag.Get("json"), ",")
		key, optional := tag[0], slices.Contains(tag[1:], "omitempty")
		value, present := sent[key]
		switch {
		case slices.Contains(set, key):
			if !present || string(value) == "null" {
				t.Errorf("%s should carry the value given: body %s", key, body)
			}
		case optional && present:
			t.Errorf("optional %s was not given, so it should be left out, but sent %s", key, value)
		case !optional && string(value) != "null":
			t.Errorf("required %s was not given, so it should be null, but sent %q", key, value)
		}
	}
}
