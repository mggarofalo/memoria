package cmd

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func grepBody(matches string, extra string) string {
	return `{"matches":[` + matches + `],"documentsSearched":9,"documentsMatched":2,"documentsSkipped":0,"truncated":false,"truncatedReason":null,"tookMs":12` + extra + `}`
}

func grepMatch(file string, line int, text string, before, after []string, stale bool) string {
	data, _ := json.Marshal(map[string]any{
		"file": file, "collection": strings.Split(file, "/")[0], "path": "x.md", "docid": "f6feba",
		"line": line, "text": text, "before": before, "after": after, "stale": stale,
	})
	return string(data)
}

func twoMatches() string {
	return grepMatch("c/new.md", 812, "Error: read ECONNRESET: socket hang up", []string{}, []string{}, false) + "," +
		grepMatch("c/old.md", 3, "ECONNRESET: again", []string{}, []string{}, false)
}

func TestGrepSendsEveryFlag(t *testing.T) {
	api := newFakeAPI(t, jsonReply(grepBody(twoMatches(), "")))
	h := newHarness(t)
	h.login(api.URL)
	code := h.run("grep", "foo.bar(", "-F", "-i", "-w", "-C", "2", "--collection", "a", "--collection", "b",
		"--glob", "a/2026-11*.md", "--max", "50", "--max-per-document", "5",
		"--project", "P", "--branch", "main", "--tag", "x", "--since", "2026-01-01", "--until", "2026-02-01")
	if code != 0 {
		t.Fatalf("code = %d, stderr = %q", code, h.stderr.String())
	}
	if req := api.requests[0]; req.Method != http.MethodPost || req.URL.Path != "/v1/grep" {
		t.Fatalf("request = %s %s", req.Method, req.URL.Path)
	}
	var sent map[string]any
	if err := json.Unmarshal([]byte(api.bodies[0]), &sent); err != nil {
		t.Fatal(err)
	}
	want := `{"collections":["a","b"],"context":2,"filters":{"branch":["main"],"project":["P"],"since":"2026-01-01","tags":["x"],"until":"2026-02-01"},` +
		`"fixed":true,"ignoreCase":true,"maxMatches":50,"maxPerDocument":5,"paths":["a/2026-11*.md"],"pattern":"foo.bar(","word":true}`
	if got, _ := json.Marshal(sent); string(got) != want {
		t.Fatalf("body = %s\nwant   %s", got, want)
	}
}

func TestGrepOmitsUnsetFlags(t *testing.T) {
	api := newFakeAPI(t, jsonReply(grepBody(twoMatches(), "")))
	h := newHarness(t)
	h.login(api.URL)
	if code := h.run("grep", "x"); code != 0 {
		t.Fatalf("code = %d", code)
	}
	if got := api.bodies[0]; got != `{"pattern":"x"}`+"\n" && got != `{"pattern":"x"}` {
		t.Fatalf("body = %q; server defaults should stay in charge", got)
	}
}

func TestGrepPrintsFileLineAndText_ForGetToRead(t *testing.T) {
	api := newFakeAPI(t, jsonReply(grepBody(twoMatches(), "")))
	h := newHarness(t)
	h.login(api.URL)
	if code := h.run("grep", "ECONNRESET:"); code != 0 {
		t.Fatalf("code = %d", code)
	}
	want := "c/new.md:812: Error: read ECONNRESET: socket hang up\nc/old.md:3: ECONNRESET: again\n"
	if got := h.stdout.String(); got != want {
		t.Fatalf("stdout = %q", got)
	}
	if h.stderr.Len() != 0 {
		t.Fatalf("stderr = %q", h.stderr.String())
	}
}

func TestGrepContext_SharedLinesOnce_AndASeparatorBetweenGroups(t *testing.T) {
	matches := grepMatch("c/a.md", 3, "three", []string{"one", "two"}, []string{"four"}, false) + "," +
		grepMatch("c/a.md", 5, "five", []string{"four"}, []string{"six"}, false) + "," +
		grepMatch("c/a.md", 20, "twenty", []string{"nineteen"}, []string{}, false) + "," +
		grepMatch("c/b.md", 1, "b-one", []string{}, []string{"b-two"}, false)
	api := newFakeAPI(t, jsonReply(grepBody(matches, "")))
	h := newHarness(t)
	h.login(api.URL)
	h.run("grep", "x", "-C", "2")
	want := strings.Join([]string{
		"c/a.md-1- one", "c/a.md-2- two", "c/a.md:3: three", "c/a.md-4- four", "c/a.md:5: five", "c/a.md-6- six",
		"--", "c/a.md-19- nineteen", "c/a.md:20: twenty",
		"--", "c/b.md:1: b-one", "c/b.md-2- b-two", "",
	}, "\n")
	if got := h.stdout.String(); got != want {
		t.Fatalf("stdout =\n%s\nwant\n%s", got, want)
	}
}

func TestGrepFilesOnly_PrintsEachFileOnce(t *testing.T) {
	matches := grepMatch("c/a.md", 3, "x", nil, nil, false) + "," + grepMatch("c/a.md", 9, "x", nil, nil, false) + "," + grepMatch("c/b.md", 1, "x", nil, nil, false)
	api := newFakeAPI(t, jsonReply(grepBody(matches, "")))
	h := newHarness(t)
	h.login(api.URL)
	h.run("grep", "x", "-l")
	if got := h.stdout.String(); got != "c/a.md\nc/b.md\n" {
		t.Fatalf("stdout = %q", got)
	}
	if !strings.Contains(api.bodies[0], `"filesOnly":true`) {
		t.Fatalf("body = %s", api.bodies[0])
	}
}

func TestGrepFormats_AndEscapesAreStripped(t *testing.T) {
	matches := grepMatch("c/a.md", 3, hostile, []string{hostile}, nil, true)
	for format, marker := range map[string]string{"": "c/a.md:3: [stale] ", "table": "c/a.md:3: [stale] ", "markdown": "(changed since indexed)"} {
		t.Run("format "+format, func(t *testing.T) {
			api := newFakeAPI(t, jsonReply(grepBody(matches, "")))
			h := newHarness(t)
			h.login(api.URL)
			args := []string{"grep", "x"}
			if format != "" {
				args = append(args, "--format", format)
			}
			if code := h.run(args...); code != 0 {
				t.Fatalf("code = %d", code)
			}
			out := h.stdout.String()
			if !strings.Contains(out, marker) {
				t.Fatalf("stdout = %q", out)
			}
			assertNoEscapes(t, out)
		})
	}
}

func TestGrepJSON_IsTheResponseAsIs(t *testing.T) {
	body := grepBody(twoMatches(), "")
	api := newFakeAPI(t, jsonReply(body))
	h := newHarness(t)
	h.login(api.URL)
	if code := h.run("grep", "x", "--format", "json"); code != 0 {
		t.Fatalf("code = %d", code)
	}
	if got := strings.TrimSpace(h.stdout.String()); got != body {
		t.Fatalf("stdout = %q", got)
	}
}

func TestGrepSaysWhatTheMatchesDoNot(t *testing.T) {
	matches := grepMatch("c/a.md", 3, "x", nil, nil, true)
	cases := map[string]string{
		`,"truncatedReason":"max_matches"`: "raise --max",
		`,"truncatedReason":"timeout"`:     "time limit",
		`,"truncatedReason":"bytes"`:       "response size limit",
	}
	for reason, notice := range cases {
		t.Run(reason, func(t *testing.T) {
			body := strings.Replace(grepBody(matches, ""), `"truncated":false,"truncatedReason":null`, `"truncated":true`+reason, 1)
			body = strings.Replace(body, `"documentsSkipped":0`, `"documentsSkipped":2`, 1)
			api := newFakeAPI(t, jsonReply(body))
			h := newHarness(t)
			h.login(api.URL)
			if code := h.run("grep", "x"); code != 0 {
				t.Fatalf("code = %d", code)
			}
			stderr := h.stderr.String()
			for _, want := range []string{notice, "1 of these matches are in documents changed", "2 documents were too large"} {
				if !strings.Contains(stderr, want) {
					t.Errorf("stderr lacks %q: %q", want, stderr)
				}
			}
		})
	}
	api := newFakeAPI(t, jsonReply(strings.Replace(grepBody(matches, ""), `"truncated":false,"truncatedReason":null`, `"truncated":true,"truncatedReason":"timeout"`, 1)))
	h := newHarness(t)
	h.login(api.URL)
	h.run("grep", "x", "--quiet")
	if h.stderr.Len() != 0 {
		t.Fatalf("--quiet still said %q", h.stderr.String())
	}
}

func TestGrepKeepsWhitespace_InTextAndPaths(t *testing.T) {
	matches := grepMatch("c/two  spaces.md", 7, "\t    indented  twice", []string{"  before"}, []string{}, false)
	api := newFakeAPI(t, jsonReply(grepBody(matches, "")))
	h := newHarness(t)
	h.login(api.URL)
	h.run("grep", "x")
	if got := h.stdout.String(); got != "c/two  spaces.md-6-   before\nc/two  spaces.md:7: \t    indented  twice\n" {
		t.Fatalf("stdout = %q", got)
	}

	api = newFakeAPI(t, jsonReply(grepBody(matches, "")))
	h = newHarness(t)
	h.login(api.URL)
	h.run("grep", "x", "-l")
	if got := h.stdout.String(); got != "c/two  spaces.md\n" {
		t.Fatalf("-l stdout = %q", got)
	}
}

func TestGrepALineBreakInsideAMatchCannotStartANewLine(t *testing.T) {
	api := newFakeAPI(t, jsonReply(grepBody(grepMatch("c/a.md", 1, "one\rc/forged.md:9: two\u2028three", nil, nil, false), "")))
	h := newHarness(t)
	h.login(api.URL)
	h.run("grep", "x")
	if got := h.stdout.String(); got != "c/a.md:1: one c/forged.md:9: two three\n" {
		t.Fatalf("stdout = %q", got)
	}
}

func TestGrepMarkdown_NumbersTheMatchAndItsContext(t *testing.T) {
	api := newFakeAPI(t, jsonReply(grepBody(grepMatch("c/a.md", 5, "five", []string{"four"}, []string{"six"}, false), "")))
	h := newHarness(t)
	h.login(api.URL)
	h.run("grep", "x", "-C", "1", "--format", "markdown")
	if got := h.stdout.String(); !strings.Contains(got, "4- four\n5: five\n6- six\n") {
		t.Fatalf("stdout = %q", got)
	}
}

func TestGrepAnUnknownReason_GetsAPlainNotice(t *testing.T) {
	body := strings.Replace(grepBody(grepMatch("c/a.md", 1, "x", nil, nil, false), ""), `"truncated":false,"truncatedReason":null`, `"truncated":true,"truncatedReason":null`, 1)
	api := newFakeAPI(t, jsonReply(body))
	h := newHarness(t)
	h.login(api.URL)
	h.run("grep", "x")
	if got := h.stderr.String(); !strings.Contains(got, "Stopped early") || strings.Contains(got, "size limit") {
		t.Fatalf("stderr = %q", got)
	}
}

func TestGrepWithNoMatches_Exits4(t *testing.T) {
	for name, body := range map[string]string{
		"none":                  grepBody("", ""),
		"none before the limit": strings.Replace(grepBody("", ""), `"truncated":false,"truncatedReason":null`, `"truncated":true,"truncatedReason":"timeout"`, 1),
	} {
		t.Run(name, func(t *testing.T) {
			api := newFakeAPI(t, jsonReply(body))
			h := newHarness(t)
			h.login(api.URL)
			if code := h.run("grep", "x"); code != 4 {
				t.Fatalf("code = %d, stderr = %q", code, h.stderr.String())
			}
			if h.stdout.Len() != 0 {
				t.Fatalf("stdout = %q", h.stdout.String())
			}
			if got := h.stderr.String(); strings.Count(got, "time limit") > 1 || strings.Count(got, "\n") != 1 {
				t.Fatalf("one message, not two: %q", got)
			}
		})
	}
}

func TestGrepRefusals(t *testing.T) {
	for _, c := range []struct {
		status int
		detail string
		exit   int
	}{
		{http.StatusBadRequest, "Invalid pattern: backreferences are not supported", 2},
		{http.StatusNotImplemented, "Grep is not available: this sidecar has no usable rg.", 1},
		{http.StatusServiceUnavailable, "retry after 2s", 5},
	} {
		t.Run(c.detail, func(t *testing.T) {
			api := newFakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/problem+json")
				if c.status == http.StatusServiceUnavailable {
					w.Header().Set("Retry-After", "2")
				}
				w.WriteHeader(c.status)
				_ = json.NewEncoder(w).Encode(map[string]any{"title": "t", "status": c.status, "detail": c.detail})
			})
			h := newHarness(t)
			h.login(api.URL)
			if code := h.run("grep", `(a)\1`); code != c.exit {
				t.Fatalf("code = %d, want %d, stderr = %q", code, c.exit, h.stderr.String())
			}
			if !strings.Contains(h.stderr.String(), c.detail) {
				t.Fatalf("stderr = %q", h.stderr.String())
			}
		})
	}
}

func TestGrepTakesExactlyOnePattern(t *testing.T) {
	for _, args := range [][]string{{"grep"}, {"grep", "two", "words"}} {
		h := newHarness(t)
		if code := h.run(args...); code != 2 {
			t.Fatalf("%v: code = %d", args, code)
		}
	}
}
