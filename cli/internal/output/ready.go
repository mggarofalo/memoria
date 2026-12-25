package output

import (
	"fmt"
	"io"
	"strings"

	"github.com/mggarofalo/memoria/cli/internal/api"
	"github.com/oapi-codegen/nullable"
)

func readinessLines(report *api.ReadinessReport, traceID string, esc Escape) []string {
	lines := []string{"Status: " + esc(report.Status) + "."}
	if reason, ok := api.Value(report.Reason); ok {
		lines = append(lines, "Reason: "+esc(reason))
	}
	if s, ok := api.Value(report.Sidecar); ok {
		lines = append(lines, sidecarLines(&s, esc)...)
	} else {
		lines = append(lines, "No backend detail: that takes a key with the admin scope.")
	}
	if traceID != "" {
		lines = append(lines, "Trace: "+esc(traceID))
	}
	return lines
}

func sidecarLines(s *api.SidecarReadiness, esc Escape) []string {
	lines := []string{
		fmt.Sprintf("Sidecar %s, up %ds. Index: %d documents, %d waiting to embed.", esc(s.Version), s.UptimeSeconds, s.Index.TotalDocuments, s.Index.NeedsEmbedding),
		fmt.Sprintf("Jobs: %d pending, persistent: %s.", s.Jobs.Pending, yesNo(persistent(s.Jobs))),
	}
	if stuck, ok := api.Value(s.Jobs.Stuck); ok {
		lines = append(lines, fmt.Sprintf("Stuck job, after %d attempts: %s", stuck.Attempts, esc(stuck.Reason)))
	}
	return append(lines, llmLines(s.Llm, esc)...)
}

// persistent reads a missing or null flag as true.
func persistent(jobs api.SidecarJobsInfo) bool {
	value, ok := api.Value(jobs.Persistent)
	return !ok || value
}

func llmLines(field nullable.Nullable[api.SidecarLlmInfo], esc Escape) []string {
	l, ok := api.Value(field)
	if !ok {
		return nil
	}
	lines := []string{fmt.Sprintf("Model work: %s mode, %d of %d workers up, unavailable: %s.", esc(l.Mode), l.WorkersUp, l.WorkersTotal, noneIfEmpty(l.Unavailable, esc))}
	if setAside, ok := api.Value(l.DocumentsSetAside); ok && setAside > 0 {
		lines = append(lines, fmt.Sprintf("Documents set aside: %d.", setAside))
	}
	return lines
}

func noneIfEmpty(items []string, esc Escape) string {
	if len(items) == 0 {
		return "none"
	}
	return esc(strings.Join(items, ","))
}

// ReadinessText renders a readiness report as lines, with esc Plain for a table and Inline for markdown.
func ReadinessText(w io.Writer, report *api.ReadinessReport, traceID string, esc Escape) error {
	var b strings.Builder
	for _, line := range readinessLines(report, traceID, esc) {
		b.WriteString(line + "\n")
	}
	return writeText(w, &b)
}
