package cmd

import "github.com/oapi-codegen/nullable"

// Request body fields are nullable.Nullable values, and what an unset field
// sends depends on the field's JSON tag, so each field needs the helper that
// matches it:
//
//   - An optional field (tag has omitempty) takes omitUnless: unset, it is left
//     out of the body.
//   - A required field (no omitempty) takes nullUnless: unset, it is sent as
//     null. Left unspecified it would send its zero value (false, 0, ""),
//     which the server would read as a real choice.
//
// The server reads a null or missing field as "use the default", so either way
// an unset flag leaves the server's default in charge.
// TestRequestBuildersLeaveNoFieldUnspecified holds every builder to this.
//
// Query parameters are still plain pointers: see optionalList and optionalString.

// send gives a field a value.
func send[T any](value T) nullable.Nullable[T] {
	return nullable.NewNullableWithValue(value)
}

// omitUnless sends value only when set holds; otherwise an optional field is left out.
func omitUnless[T any](set bool, value T) nullable.Nullable[T] {
	if !set {
		return nil
	}
	return send(value)
}

// nullUnless sends value only when set holds; otherwise a required field is sent as null.
func nullUnless[T any](set bool, value T) nullable.Nullable[T] {
	if !set {
		return nullable.NewNullNullable[T]()
	}
	return send(value)
}
