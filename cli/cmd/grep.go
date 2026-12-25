package cmd

import (
	"context"
	"fmt"
	"io"

	"github.com/spf13/cobra"

	"github.com/mggarofalo/memoria/cli/internal/api"
	"github.com/mggarofalo/memoria/cli/internal/apperr"
	"github.com/mggarofalo/memoria/cli/internal/output"
)

type grepOptions struct {
	fixed          bool
	ignoreCase     bool
	word           bool
	context        int32
	filesOnly      bool
	collections    []string
	globs          []string
	max            int32
	maxPerDocument int32
	projects       []string
	branches       []string
	tags           []string
	since          string
	until          string
}

func newGrepCmd(a *app) *cobra.Command {
	var o grepOptions
	cmd := &cobra.Command{
		Use:   "grep <pattern>",
		Short: "Find exact text or a regular expression",
		Long: `Runs ripgrep on the server over the indexed documents, newest first, and prints
each match as file:line: text. Use it for what query cannot match: an error
message, a code fragment such as foo.bar(, a path. Pass the file and line to
'memoria get' to read around a match.

The pattern is a Rust regular expression, or a literal with -F. The engine never
backtracks, so backreferences and look-around are refused. A pattern that starts
with '-' goes after '--'.

A run stops at --max matches (the server's default is 100), at the response size
limit, or at the server's time limit, and says so on stderr. Exits 4 when
nothing matches.`,
		Example: `  memoria grep -F 'ECONNRESET:' --collection claude-sessions
  memoria grep -i 'retry(ing)? budget' --project Receipts --since 2026-01-01 -C 2
  memoria grep -l -F 'foo.bar(' --glob 'claude-sessions/2026-11*.md'`,
		Args: func(_ *cobra.Command, args []string) error {
			if len(args) != 1 {
				return apperr.New(apperr.KindUsage, "grep takes exactly one pattern; quote one with spaces")
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			return a.grep(cmd.Context(), buildGrepRequest(cmd, &o, args[0]), o.filesOnly)
		},
	}
	f := cmd.Flags()
	f.BoolVarP(&o.fixed, "fixed-strings", "F", false, "Match the pattern as a literal string")
	f.BoolVarP(&o.ignoreCase, "ignore-case", "i", false, "Ignore case")
	f.BoolVarP(&o.word, "word-regexp", "w", false, "Match whole words only")
	f.Int32VarP(&o.context, "context", "C", 0, "Lines of context on each side of a match, 0 to 3")
	f.BoolVarP(&o.filesOnly, "files-with-matches", "l", false, "Print each matching file once, not the matches")
	f.StringArrayVar(&o.collections, "collection", nil, "Collection to search; repeat for several")
	f.StringArrayVar(&o.globs, "glob", nil, "Search only documents matching this glob over collection/path, such as 'claude-sessions/2026-11*.md'; repeatable")
	f.Int32Var(&o.max, "max", 0, "Most matches to return, 1 to 1000")
	f.Int32Var(&o.maxPerDocument, "max-per-document", 0, "Most matches from one document, 1 to 100")
	f.StringArrayVar(&o.projects, "project", nil, "Frontmatter filter: project equals any of these; repeatable")
	f.StringArrayVar(&o.branches, "branch", nil, "Frontmatter filter: git branch equals any of these; repeatable")
	f.StringArrayVar(&o.tags, "tag", nil, "Frontmatter filter: every listed tag must be present; repeatable")
	f.StringVar(&o.since, "since", "", "Frontmatter filter: start time on or after this date or timestamp")
	f.StringVar(&o.until, "until", "", "Frontmatter filter: start time on or before this; a bare date covers the day")
	return cmd
}

// buildGrepRequest sends only what the user set, so the server's defaults stay in charge.
func buildGrepRequest(cmd *cobra.Command, o *grepOptions, pattern string) api.GrepRequest {
	changed := cmd.Flags().Changed
	request := api.GrepRequest{
		Pattern:        send(pattern),
		Collections:    omitUnless(len(o.collections) > 0, o.collections),
		Paths:          omitUnless(len(o.globs) > 0, o.globs),
		Fixed:          omitUnless(changed("fixed-strings"), o.fixed),
		IgnoreCase:     omitUnless(changed("ignore-case"), o.ignoreCase),
		Word:           omitUnless(changed("word-regexp"), o.word),
		FilesOnly:      omitUnless(changed("files-with-matches"), o.filesOnly),
		Context:        omitUnless(changed("context"), o.context),
		MaxMatches:     omitUnless(changed("max"), o.max),
		MaxPerDocument: omitUnless(changed("max-per-document"), o.maxPerDocument),
	}
	filters := api.FrontmatterFilters{
		Project: omitUnless(len(o.projects) > 0, o.projects),
		Branch:  omitUnless(len(o.branches) > 0, o.branches),
		Tags:    omitUnless(len(o.tags) > 0, o.tags),
		Since:   omitUnless(o.since != "", o.since),
		Until:   omitUnless(o.until != "", o.until),
	}
	filtered := len(o.projects) > 0 || len(o.branches) > 0 || len(o.tags) > 0 || o.since != "" || o.until != ""
	request.Filters = omitUnless(filtered, filters)
	return request
}

func (a *app) grep(ctx context.Context, request api.GrepRequest, filesOnly bool) error {
	s, err := a.connect()
	if err != nil {
		return err
	}
	resp, err := s.client.GrepWithResponse(ctx, request)
	if err != nil {
		return apperr.FromTransport(err)
	}
	if err := checkResponse(resp.StatusCode(), resp.HTTPResponse.Header, resp.Body); err != nil {
		return err
	}
	if err := requireShape(resp.JSON200 != nil && resp.JSON200.Matches != nil); err != nil {
		return err
	}
	result := resp.JSON200
	if err := a.present(ctx, output.Table, resp.Body, map[output.Format]func(io.Writer) error{
		output.Table:    func(w io.Writer) error { return output.GrepText(w, result, filesOnly) },
		output.Markdown: func(w io.Writer) error { return output.GrepMarkdown(w, result, filesOnly) },
	}); err != nil {
		return err
	}
	return a.reportGrep(result)
}

// reportGrep says on stderr what the matches alone do not: that the run stopped early,
// that a line may have moved, or that a document was too large to read.
func (a *app) reportGrep(result *api.GrepResult) error {
	stale := 0
	for _, m := range result.Matches {
		if m.Stale {
			stale++
		}
	}
	if stale > 0 {
		a.info(fmt.Sprintf("%d of these matches are in documents changed since the index last read them, so 'memoria get' may not show them at that line yet.", stale))
	}
	if result.DocumentsSkipped > 0 {
		a.info(fmt.Sprintf("%d documents were too large to search.", result.DocumentsSkipped))
	}
	reason := result.TruncatedReason.GetOrEmpty()
	if len(result.Matches) == 0 {
		if reason == "timeout" {
			return apperr.New(apperr.KindNotFound, "no matches before the server's time limit; narrow the search")
		}
		return apperr.New(apperr.KindNotFound, "no matches")
	}
	if result.Truncated {
		a.info(truncationNotice(reason))
	}
	return nil
}

func truncationNotice(reason string) string {
	switch reason {
	case "max_matches":
		return "Stopped at the match limit, so there may be more. Narrow the search, or raise --max."
	case "timeout":
		return "Stopped at the server's time limit, so there may be more. Narrow the search with --collection, --glob, --project or --since."
	case "bytes":
		return "Stopped at the response size limit, so there may be more. Narrow the search."
	default:
		return "Stopped early, so there may be more. Narrow the search."
	}
}
