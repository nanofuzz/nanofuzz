package runtime

import "fmt"

// Version of the nanofuzz runtime for Go.
const Version = "0.4.3"

// ExceptionCause represents a shallow chained underlying cause of an exception.
type ExceptionCause struct {
	Name    string  `json:"name"`
	Message string  `json:"message"`
	Stack   *string `json:"stack,omitempty"`
	IsPanic *bool   `json:"isPanic,omitempty"`
}

// ExceptionDetails represents structured details of an uncaught exception or panic.
type ExceptionDetails struct {
	Name    string          `json:"name"`
	Message string          `json:"message"`
	Stack   *string         `json:"stack,omitempty"`
	IsPanic *bool           `json:"isPanic,omitempty"`
	Cause   *ExceptionCause `json:"cause,omitempty"`
}

// FuzzTestResult represents the input and output of a single fuzz run.
type FuzzTestResult struct {
	In               []any             `json:"in"`
	Out              any               `json:"out"`
	Exception        bool              `json:"exception"`
	Timeout          bool              `json:"timeout"`
	ExceptionDetails *ExceptionDetails `json:"exceptionDetails,omitempty"`
}

// ValidatorResult represents the outcome of a property test validator.
type ValidatorResult string

const (
	Pass    ValidatorResult = "pass"
	Fail    ValidatorResult = "fail"
	Unknown ValidatorResult = "unknown"
)

// UnsatisfiedAssumptionError is panicked when an Assume precondition fails.
type UnsatisfiedAssumptionError struct {
	Message string
}

func (e UnsatisfiedAssumptionError) Error() string {
	return fmt.Sprintf("unsatisfied assumption: %s", e.Message)
}

// Assume filters out invalid test inputs. If condition is false, it panics with UnsatisfiedAssumptionError.
func Assume(condition bool, msg ...string) {
	if !condition {
		m := "precondition not met"
		if len(msg) > 0 && msg[0] != "" {
			m = msg[0]
		}
		panic(UnsatisfiedAssumptionError{Message: m})
	}
}

// AssertionError is panicked when an Assert condition fails.
type AssertionError struct {
	Message string
}

func (e AssertionError) Error() string {
	return fmt.Sprintf("assertion failed: %s", e.Message)
}

// Assert verifies a condition. If condition is false, it panics with AssertionError.
func Assert(condition bool, msg ...string) {
	if !condition {
		m := "assertion failed"
		if len(msg) > 0 && msg[0] != "" {
			m = msg[0]
		}
		panic(AssertionError{Message: m})
	}
}
