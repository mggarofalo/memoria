package output

import (
	"bytes"
	"fmt"
	"io"
	"strings"

	"github.com/mggarofalo/memoria/cli/internal/api"
	"github.com/mggarofalo/memoria/cli/internal/termsafe"
)

// GrepText renders matches as rg does: `file:line: text` for a match and
// `file-line- text` for context, with `--` between groups that do not touch.
// A context line two matches share is printed once. filesOnly prints each
// matching file once instead, so the output feeds `memoria get` line by line.
func GrepText(w io.Writer, result *api.GrepResult, filesOnly bool) error {
	var buf bytes.Buffer
	if filesOnly {
		seen := map[string]bool{}
		for _, m := range result.Matches {
			if !seen[m.File] {
				seen[m.File] = true
				fmt.Fprintln(&buf, termsafe.Within(m.File))
			}
		}
	} else {
		writeGrepLines(&buf, result.Matches)
	}
	_, err := w.Write(buf.Bytes())
	return err
}

func writeGrepLines(buf *bytes.Buffer, matches []api.GrepMatch) {
	g := grepWriter{buf: buf}
	for _, m := range matches {
		g.withContext = g.withContext || len(m.Before) > 0 || len(m.After) > 0
	}
	for _, m := range matches {
		g.write(m)
	}
}

// grepWriter remembers the last line it printed in the current file, so lines two
// matches share are printed once and a gap gets a separator.
type grepWriter struct {
	buf         *bytes.Buffer
	withContext bool
	file        string
	last        int
}

func (g *grepWriter) write(m api.GrepMatch) {
	first := int(m.Line) - len(m.Before)
	if m.File != g.file {
		if g.withContext && g.file != "" {
			g.buf.WriteString("--\n")
		}
		g.file, g.last = m.File, 0
	} else if g.withContext && first > g.last+1 {
		g.buf.WriteString("--\n")
	}
	for i, text := range m.Before {
		g.line(first+i, '-', text, false)
	}
	g.line(int(m.Line), ':', m.Text, m.Stale)
	for i, text := range m.After {
		g.line(int(m.Line)+1+i, '-', text, false)
	}
}

func (g *grepWriter) line(number int, mark byte, text string, stale bool) {
	if number <= g.last {
		return
	}
	flag := ""
	if stale {
		flag = staleFlag + " "
	}
	fmt.Fprintf(g.buf, "%s%c%d%c %s%s\n", termsafe.Within(g.file), mark, number, mark, flag, termsafe.Within(text))
	g.last = number
}

// staleFlag leads a match whose document changed after the index read it. It comes
// after `file:line: `, so the address still reads the same way.
const staleFlag = "[stale]"

// GrepMarkdown renders each match under its `file:line`, with its context in one fence.
func GrepMarkdown(w io.Writer, result *api.GrepResult, filesOnly bool) error {
	var b strings.Builder
	if filesOnly {
		seen := map[string]bool{}
		for _, m := range result.Matches {
			if !seen[m.File] {
				seen[m.File] = true
				fmt.Fprintf(&b, "- %s\n", codeSpan(termsafe.Within(m.File)))
			}
		}
		return writeText(w, &b)
	}
	for _, m := range result.Matches {
		location := codeSpan(fmt.Sprintf("%s:%d", termsafe.Within(m.File), m.Line))
		if m.Stale {
			location += " (changed since indexed)"
		}
		// Numbered as the text output marks them: `:` for the match, `-` for context.
		first := int(m.Line) - len(m.Before)
		lines := make([]string, 0, len(m.Before)+1+len(m.After))
		for i, text := range m.Before {
			lines = append(lines, fmt.Sprintf("%d- %s", first+i, termsafe.Within(text)))
		}
		lines = append(lines, fmt.Sprintf("%d: %s", m.Line, termsafe.Within(m.Text)))
		for i, text := range m.After {
			lines = append(lines, fmt.Sprintf("%d- %s", int(m.Line)+1+i, termsafe.Within(text)))
		}
		fmt.Fprintf(&b, "%s\n\n%s\n", location, fenced(strings.Join(lines, "\n")))
	}
	return writeText(w, &b)
}
