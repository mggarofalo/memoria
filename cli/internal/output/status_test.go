package output

import (
	"bytes"
	"strings"
	"testing"

	"github.com/mggarofalo/memoria/cli/internal/api"
	"github.com/oapi-codegen/nullable"
)

func statusWith(needs nullable.Nullable[int32]) *api.IndexStatus {
	return &api.IndexStatus{
		TotalDocuments: 3723,
		NeedsEmbedding: needs,
		HasVectorIndex: true,
		Collections:    []api.IndexCollectionStatus{{Name: "notes", Documents: 1575}},
	}
}

// The server may leave the count out or send it as null; printed with %d, a pointer to it was its address.
func TestStatusSaysHowManyNeedEmbedding(t *testing.T) {
	counts := map[string]struct {
		needs nullable.Nullable[int32]
		want  string
	}{
		"a count": {some[int32](44), "needs embedding: 44\n"},
		"missing": {nil, "needs embedding: unknown\n"},
		"null":    {nullable.NewNullNullable[int32](), "needs embedding: unknown\n"},
	}
	for name, render := range map[string]func(*bytes.Buffer, *api.IndexStatus) error{
		"table":    func(b *bytes.Buffer, s *api.IndexStatus) error { return StatusTable(b, s) },
		"markdown": func(b *bytes.Buffer, s *api.IndexStatus) error { return StatusMarkdown(b, s) },
	} {
		for count, tc := range counts {
			var out bytes.Buffer
			if err := render(&out, statusWith(tc.needs)); err != nil {
				t.Fatalf("%s, %s: %v", name, count, err)
			}
			got := out.String()
			if !strings.Contains(got, tc.want) || !strings.Contains(got, "documents: 3723") || !strings.Contains(got, "notes") {
				t.Errorf("%s, %s: %q", name, count, got)
			}
		}
	}
}
