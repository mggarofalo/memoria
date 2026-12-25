package api

import "github.com/oapi-codegen/nullable"

// Value returns a nullable field's value and whether there is one. A field
// that was left out and a field sent as null both read as no value. Test a
// response field with Value, never against nil: an explicit null is a non-nil
// map.
func Value[T any](field nullable.Nullable[T]) (T, bool) {
	value, err := field.Get()
	return value, err == nil
}

// Pointer is a nullable field's value as a pointer, nil when there is none.
func Pointer[T any](field nullable.Nullable[T]) *T {
	if value, ok := Value(field); ok {
		return &value
	}
	return nil
}
