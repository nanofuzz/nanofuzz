package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"runtime/debug"
	"time"

	"github.com/nanofuzz/runtime"
	"github.com/nanofuzz/runtime/coverage"
	/* __NANOFUZZ_IMPORTS__ */)

type RunnerInput struct {
	Seq         int64             `json:"seq"`
	Args        []any             `json:"args"`
	Repetitions int               `json:"repetitions"`
	Timeout     int64             `json:"timeout"`
	Validators  []string          `json:"validators"`
	Env         map[string]string `json:"env"`
}

type ValidatorResult struct {
	Tag     string `json:"tag"`
	Value   any    `json:"value,omitempty"`
	Message string `json:"message,omitempty"`
}

type RunnerResultItemPayload struct {
	Tag          string                           `json:"tag"`
	Value        any                              `json:"value,omitempty"`
	Message      string                           `json:"message,omitempty"`
	Name         string                           `json:"name,omitempty"`
	Source       string                           `json:"source,omitempty"`
	Stack        *string                          `json:"stack,omitempty"`
	IsPanic      *bool                            `json:"isPanic,omitempty"`
	Cause        *runtime.ExceptionCause          `json:"cause,omitempty"`
	Validators   map[string]ValidatorResult       `json:"validators,omitempty"`
	CoverageData map[string]coverage.FileCoverage `json:"coverageData,omitempty"`
}

type RunnerResultPayload struct {
	Results []RunnerResultItemPayload `json:"results"`
	Seq     int64                     `json:"seq"`
	RunTime float64                   `json:"runTime"`
}

func writeMsg(payload any) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	lenBuf := make([]byte, 4)
	binary.BigEndian.PutUint32(lenBuf, uint32(len(data)))
	if _, err := os.Stdout.Write(lenBuf); err != nil {
		return err
	}
	if _, err := os.Stdout.Write(data); err != nil {
		return err
	}
	return nil
}

var MANIFEST = []coverage.FileCoverageSpec{
	/* __NANOFUZZ_COVERAGE_MANIFEST__ */
}

func main() {
	// Send READY handshake message
	if err := writeMsg("READY"); err != nil {
		return
	}

	// Send initial static coverage metadata
	const staticCovJSON = `/* __NANOFUZZ_STATIC_COV_JSON__ */`
	var staticCov any
	_ = json.Unmarshal([]byte(staticCovJSON), &staticCov)
	if err := writeMsg(staticCov); err != nil {
		return
	}

	// Send initialization coverage hits (from init() and top-level var declarations)
	initCov := coverage.TakeMultiHits(MANIFEST)
	if err := writeMsg(initCov); err != nil {
		return
	}

	for {
		lenBuf := make([]byte, 4)
		if _, err := io.ReadFull(os.Stdin, lenBuf); err != nil {
			break
		}
		length := binary.BigEndian.Uint32(lenBuf)
		payload := make([]byte, length)
		if _, err := io.ReadFull(os.Stdin, payload); err != nil {
			break
		}

		var input RunnerInput
		if err := json.Unmarshal(payload, &input); err != nil {
			resp := RunnerResultPayload{
				Results: []RunnerResultItemPayload{
					{
						Tag:     "error",
						Name:    "PayloadDeserializationError",
						Message: err.Error(),
						Source:  "put",
					},
				},
				Seq:     -1,
				RunTime: 0,
			}
			_ = writeMsg(resp)
			continue
		}

		// Propagate dynamic environment variables (e.g. NANOFUZZ_PROVENANCE for bug elicitation tracking)
		if input.Env != nil {
			for k, v := range input.Env {
				os.Setenv(k, v)
			}
		}

		coverage.Reset()

		/* __NANOFUZZ_ARG_CONVERSIONS__ */

		startRun := time.Now()
		reps := input.Repetitions
		if reps < 1 {
			reps = 1
		}

		var results []RunnerResultItemPayload

		for _r := 0; _r < reps; _r++ {
			coverage.Reset()

			var singleOut any
			var panicked any
			var panicStack string
			var isSkip bool
			var skipMsg string
			var isTimeout bool

			putOutcome, putTimedOut := invokeWithTimeout(func() any {
				/* __NANOFUZZ_FN_CALL__ */
				return nil
			}, input.Timeout)
			singleOut = putOutcome.value
			panicked = putOutcome.panicked
			panicStack = putOutcome.panicStack
			isTimeout = putTimedOut
			if u, ok := panicked.(runtime.UnsatisfiedAssumptionError); ok {
				isSkip = true
				skipMsg = u.Message
				panicked = nil
			} else if u, ok := panicked.(*runtime.UnsatisfiedAssumptionError); ok && u != nil {
				isSkip = true
				skipMsg = u.Message
				panicked = nil
			}

			itemCov := coverage.TakeMultiHits(MANIFEST)

			var validatorsRes map[string]ValidatorResult
			_ = panicStack
			/* __NANOFUZZ_VALIDATORS__ */

			if isSkip {
				results = append(results, RunnerResultItemPayload{
					Tag:          "skip",
					Message:      skipMsg,
					CoverageData: itemCov,
					Validators:   validatorsRes,
				})
			} else if isTimeout {
				results = append(results, RunnerResultItemPayload{
					Tag:          "timeout",
					Validators:   validatorsRes,
					CoverageData: itemCov,
				})
			} else if panicked != nil {
				isP := true
				var causeDetails *runtime.ExceptionCause
				if errVal, ok := panicked.(error); ok {
					if unwrap, ok := errVal.(interface{ Unwrap() error }); ok {
						if uErr := unwrap.Unwrap(); uErr != nil {
							causeDetails = &runtime.ExceptionCause{
								Name:    fmt.Sprintf("%T", uErr),
								Message: uErr.Error(),
							}
						}
					}
				}
				results = append(results, RunnerResultItemPayload{
					Tag:          "error",
					Name:         "Panic",
					Message:      fmt.Sprint(panicked),
					Source:       "put",
					Stack:        &panicStack,
					IsPanic:      &isP,
					Cause:        causeDetails,
					Validators:   validatorsRes,
					CoverageData: itemCov,
				})
			} else {
				results = append(results, RunnerResultItemPayload{
					Tag:          "value",
					Value:        singleOut,
					Validators:   validatorsRes,
					CoverageData: itemCov,
				})
			}
		}

		resp := RunnerResultPayload{
			Results: results,
			Seq:     input.Seq,
			RunTime: float64(time.Since(startRun).Microseconds()) / 1000.0,
		}
		_ = writeMsg(resp)
	}
}

type invocationOutcome struct {
	value      any
	panicked   any
	panicStack string
}

func invokeWithTimeout(fn func() any, timeoutMs int64) (invocationOutcome, bool) {
	done := make(chan invocationOutcome, 1)
	go func() {
		outcome := invocationOutcome{}
		defer func() {
			if recovered := recover(); recovered != nil {
				outcome.panicked = recovered
				outcome.panicStack = string(debug.Stack())
			}
			done <- outcome
		}()
		outcome.value = fn()
	}()

	if timeoutMs <= 0 {
		return <-done, false
	}

	timer := time.NewTimer(time.Duration(timeoutMs) * time.Millisecond)
	defer timer.Stop()
	select {
	case outcome := <-done:
		return outcome, false
	case <-timer.C:
		return invocationOutcome{}, true
	}
} // fn: invokeWithTimeout
