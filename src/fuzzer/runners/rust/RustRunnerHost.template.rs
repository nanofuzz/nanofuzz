use rmp_serde;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};

#[allow(
    dead_code,
    unused_imports,
    unused_variables,
    unused_assignments,
    unused_mut,
    non_snake_case
)]
mod target {
    include!("/* __NANOFUZZ_TARGET_PATH__ */");
    /* __NANOFUZZ_SHIM__ */
}
#[allow(unused_imports)]
use target::*;

#[derive(Deserialize, Debug, Clone)]
struct RunnerInput {
    seq: i64,
    args: Vec<serde_json::Value>,
    repetitions: usize,
    timeout: u64,
    validators: Vec<String>,
    env: HashMap<String, String>,
}

#[derive(Serialize, Debug)]
#[serde(tag = "tag")]
enum ValidatorResult {
    #[serde(rename = "value")]
    Value { value: serde_json::Value },
    #[serde(rename = "error")]
    Error { message: String },
    #[serde(rename = "skip")]
    Skip { message: String },
    #[serde(rename = "timeout")]
    Timeout,
}

#[derive(Serialize, Debug)]
#[serde(tag = "tag")]
enum RunnerResultItemPayload {
    #[serde(rename = "value")]
    Value {
        value: serde_json::Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        validators: Option<HashMap<String, ValidatorResult>>,
        #[serde(rename = "coverageData", skip_serializing_if = "Option::is_none")]
        coverage_data: Option<HashMap<String, nanofuzz_runtime::coverage::FileCoverage>>,
    },
    #[serde(rename = "error")]
    Error {
        name: String,
        message: String,
        source: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        validators: Option<HashMap<String, ValidatorResult>>,
        #[serde(rename = "coverageData", skip_serializing_if = "Option::is_none")]
        coverage_data: Option<HashMap<String, nanofuzz_runtime::coverage::FileCoverage>>,
    },
    #[serde(rename = "skip")]
    Skip {
        message: String,
        #[serde(rename = "coverageData", skip_serializing_if = "Option::is_none")]
        coverage_data: Option<HashMap<String, nanofuzz_runtime::coverage::FileCoverage>>,
    },
    #[serde(rename = "timeout")]
    Timeout {
        #[serde(skip_serializing_if = "Option::is_none")]
        validators: Option<HashMap<String, ValidatorResult>>,
        #[serde(rename = "coverageData", skip_serializing_if = "Option::is_none")]
        coverage_data: Option<HashMap<String, nanofuzz_runtime::coverage::FileCoverage>>,
    },
}

#[derive(Serialize, Debug)]
struct RunnerResultPayload {
    results: Vec<RunnerResultItemPayload>,
    seq: i64,
    #[serde(rename = "runTime")]
    run_time: f64,
}

fn write_msg(msg: &[u8]) -> io::Result<()> {
    let mut s = io::stdout().lock();
    s.write_all(&(msg.len() as u32).to_be_bytes())?;
    s.write_all(msg)?;
    s.flush()
}

use nanofuzz_runtime::block_on;

const MANIFEST: &[nanofuzz_runtime::coverage::FileCoverageSpec] = &[
    /* __NANOFUZZ_COVERAGE_MANIFEST__ */
];

#[no_mangle]
pub extern "C" fn __nanofuzz_hit_stmt(file_id: u32, id: u32) {
    nanofuzz_runtime::coverage::hit_stmt(file_id, id);
}

#[no_mangle]
pub extern "C" fn __nanofuzz_hit_fn(file_id: u32, id: u32) {
    nanofuzz_runtime::coverage::hit_fn(file_id, id);
}

#[no_mangle]
pub extern "C" fn __nanofuzz_hit_branch(file_id: u32, branch_id: u32, arm_id: u32) {
    nanofuzz_runtime::coverage::hit_branch(file_id, branch_id, arm_id);
}

fn main() -> io::Result<()> {
    // Suppress default panic printing to stderr so intentional fuzzer panics do not clutter output
    std::panic::set_hook(Box::new(|_| {}));

    // Send READY handshake message
    write_msg(&rmp_serde::to_vec("READY").unwrap())?;

    // Send initial static coverage metadata
    const STATIC_COV_JSON: &str = r#"/* __NANOFUZZ_STATIC_COV_JSON__ */"#;
    let static_cov: serde_json::Value =
        serde_json::from_str(STATIC_COV_JSON).unwrap_or(serde_json::Value::Null);
    write_msg(&rmp_serde::to_vec_named(&static_cov).unwrap())?;

    let mut stdin = io::stdin().lock();
    loop {
        let mut len_buf = [0u8; 4];
        if stdin.read_exact(&mut len_buf).is_err() {
            break;
        }
        let len = u32::from_be_bytes(len_buf) as usize;
        let mut payload = vec![0u8; len];
        stdin.read_exact(&mut payload)?;

        let input: RunnerInput = match rmp_serde::from_slice::<serde_json::Value>(&payload)
            .map_err(|e| format!("{}", e))
            .and_then(|v| serde_json::from_value(v).map_err(|e| format!("{}", e)))
        {
            Ok(v) => v,
            Err(e) => {
                let resp = RunnerResultPayload {
                    results: vec![RunnerResultItemPayload::Error {
                        name: "PayloadDeserializationError".to_string(),
                        message: format!("Failed to deserialize runner payload: {}", e),
                        source: "put",
                        validators: None,
                        coverage_data: None,
                    }],
                    seq: -1,
                    run_time: 0.0,
                };
                write_msg(&rmp_serde::to_vec_named(&resp).unwrap())?;
                continue;
            }
        };

        // Propagate dynamic environment variables (e.g. NANOFUZZ_PROVENANCE)
        for (k, v) in &input.env {
            unsafe {
                std::env::set_var(k, v);
            }
        }

        nanofuzz_runtime::coverage::reset();

        let start_run = std::time::Instant::now();
        let timeout_ms = input.timeout;

        let mut total_cov: HashMap<String, nanofuzz_runtime::coverage::FileCoverage> =
            HashMap::new();
        let mut results = Vec::new();

        if input.repetitions > 1 {
            for _ in 0..input.repetitions {
                let thread_input = input.clone();
                let (outcome, cov) = invoke_with_timeout(
                    move || -> Result<serde_json::Value, String> {
                        let input = thread_input;
                        /* __NANOFUZZ_ARG_CONVERSIONS__ */
                        let json_val = { /* __NANOFUZZ_FN_CALL__ */ };
                        Ok(json_val)
                    },
                    timeout_ms,
                );
                total_cov = merge_coverage(total_cov, cov);

                match outcome {
                    CallOutcome::Value(Ok(val)) => {
                        results.push(RunnerResultItemPayload::Value {
                            value: val,
                            validators: None,
                            coverage_data: None,
                        });
                    }
                    CallOutcome::Value(Err(_deser_err)) => {
                        results.clear();
                        break;
                    }
                    CallOutcome::Timeout => {
                        results.push(RunnerResultItemPayload::Timeout {
                            validators: None,
                            coverage_data: None,
                        });
                    }
                    CallOutcome::Skip(msg) => {
                        results.push(RunnerResultItemPayload::Skip {
                            message: msg,
                            coverage_data: None,
                        });
                    }
                    CallOutcome::Error { name, message } => {
                        results.push(RunnerResultItemPayload::Error {
                            name,
                            message,
                            source: "put",
                            validators: None,
                            coverage_data: None,
                        });
                    }
                }
            }
            if results.is_empty() {
                continue;
            }
            if !results.is_empty() {
                match &mut results[0] {
                    RunnerResultItemPayload::Value { coverage_data, .. }
                    | RunnerResultItemPayload::Error { coverage_data, .. }
                    | RunnerResultItemPayload::Skip { coverage_data, .. }
                    | RunnerResultItemPayload::Timeout { coverage_data, .. } => {
                        *coverage_data = Some(total_cov);
                    }
                }
            }
        } else {
            let thread_input = input.clone();
            let (outcome, cov) = invoke_with_timeout(
                move || -> Result<serde_json::Value, String> {
                    let input = thread_input;
                    /* __NANOFUZZ_ARG_CONVERSIONS__ */
                    let json_val = { /* __NANOFUZZ_FN_CALL__ */ };
                    Ok(json_val)
                },
                timeout_ms,
            );
            total_cov = merge_coverage(total_cov, cov);

            match outcome {
                CallOutcome::Value(Err(_deser_err)) => {
                    continue;
                }
                CallOutcome::Skip(skip_msg) => {
                    let run_time = start_run.elapsed().as_secs_f64() * 1000.0;
                    let resp = RunnerResultPayload {
                        results: vec![RunnerResultItemPayload::Skip {
                            message: skip_msg,
                            coverage_data: Some(total_cov),
                        }],
                        seq: input.seq,
                        run_time,
                    };
                    let msg_bytes = rmp_serde::to_vec_named(&resp).unwrap_or_default();
                    write_msg(&msg_bytes)?;
                    continue;
                }
                CallOutcome::Value(Ok(val)) => {
                    let values = vec![val.clone()];
                    let is_exception = false;
                    let is_timeout = false;
                    /* __NANOFUZZ_VALIDATORS__ */
                    results.push(RunnerResultItemPayload::Value {
                        value: val,
                        validators: validators_res,
                        coverage_data: Some(total_cov),
                    });
                }
                CallOutcome::Timeout => {
                    let values: Vec<serde_json::Value> = Vec::new();
                    let is_exception = false;
                    let is_timeout = true;
                    /* __NANOFUZZ_VALIDATORS__ */
                    results.push(RunnerResultItemPayload::Timeout {
                        validators: validators_res,
                        coverage_data: Some(total_cov),
                    });
                }
                CallOutcome::Error { name, message } => {
                    let values: Vec<serde_json::Value> = Vec::new();
                    let is_exception = true;
                    let is_timeout = false;
                    /* __NANOFUZZ_VALIDATORS__ */
                    results.push(RunnerResultItemPayload::Error {
                        name,
                        message,
                        source: "put",
                        validators: validators_res,
                        coverage_data: Some(total_cov),
                    });
                }
            }
        }

        let run_time = start_run.elapsed().as_secs_f64() * 1000.0;
        let response = RunnerResultPayload {
            results,
            seq: input.seq,
            run_time,
        };

        let msg_bytes = match rmp_serde::to_vec_named(&response) {
            Ok(bytes) => bytes,
            Err(e) => {
                let err_resp = RunnerResultPayload {
                    results: vec![RunnerResultItemPayload::Error {
                        name: "SerializationError".to_string(),
                        message: format!("Serialization failure: {}", e),
                        source: "host",
                        validators: None,
                        coverage_data: None,
                    }],
                    seq: input.seq,
                    run_time: 0.0,
                };
                rmp_serde::to_vec_named(&err_resp).unwrap_or_default()
            }
        };
        write_msg(&msg_bytes)?;
    }

    Ok(())
} // fn: main

enum CallOutcome<T> {
    Value(T),
    Timeout,
    Skip(String),
    Error { name: String, message: String },
}

fn invoke_with_timeout<F, R>(
    f: F,
    timeout_ms: u64,
) -> (
    CallOutcome<R>,
    HashMap<String, nanofuzz_runtime::coverage::FileCoverage>,
)
where
    F: FnOnce() -> R + Send + 'static,
    R: Send + 'static,
{
    if timeout_ms == 0 {
        let r = catch_unwind(AssertUnwindSafe(f));
        let cov = nanofuzz_runtime::coverage::take_multi_hits(MANIFEST);
        let outcome = match r {
            Ok(v) => CallOutcome::Value(v),
            Err(panic_err) => {
                if let Some(assump) =
                    panic_err.downcast_ref::<nanofuzz_runtime::UnsatisfiedAssumption>()
                {
                    CallOutcome::Skip(assump.message.clone())
                } else {
                    let msg = panic_err
                        .downcast_ref::<String>()
                        .cloned()
                        .or_else(|| {
                            panic_err
                                .downcast_ref::<&'static str>()
                                .map(|s| s.to_string())
                        })
                        .unwrap_or_else(|| "panic".to_string());
                    CallOutcome::Error {
                        name: "Panic".to_string(),
                        message: msg,
                    }
                }
            }
        };
        (outcome, cov)
    } else {
        let (tx, rx) = std::sync::mpsc::channel();
        let _ = std::thread::spawn(move || {
            let r = catch_unwind(AssertUnwindSafe(f));
            let cov = nanofuzz_runtime::coverage::take_multi_hits(MANIFEST);
            let _ = tx.send((r, cov));
        });
        match rx.recv_timeout(std::time::Duration::from_millis(timeout_ms)) {
            Ok((Ok(v), cov)) => (CallOutcome::Value(v), cov),
            Ok((Err(panic_err), cov)) => {
                let outcome = if let Some(assump) =
                    panic_err.downcast_ref::<nanofuzz_runtime::UnsatisfiedAssumption>()
                {
                    CallOutcome::Skip(assump.message.clone())
                } else {
                    let msg = panic_err
                        .downcast_ref::<String>()
                        .cloned()
                        .or_else(|| {
                            panic_err
                                .downcast_ref::<&'static str>()
                                .map(|s| s.to_string())
                        })
                        .unwrap_or_else(|| "panic".to_string());
                    CallOutcome::Error {
                        name: "Panic".to_string(),
                        message: msg,
                    }
                };
                (outcome, cov)
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                (CallOutcome::Timeout, HashMap::new())
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => (
                CallOutcome::Error {
                    name: "Panic".to_string(),
                    message: "Thread disconnected unexpectedly".to_string(),
                },
                HashMap::new(),
            ),
        }
    }
} // fn: invoke_with_timeout

fn merge_coverage(
    mut base: HashMap<String, nanofuzz_runtime::coverage::FileCoverage>,
    incoming: HashMap<String, nanofuzz_runtime::coverage::FileCoverage>,
) -> HashMap<String, nanofuzz_runtime::coverage::FileCoverage> {
    for (path, file_cov) in incoming {
        let entry =
            base.entry(path.clone())
                .or_insert_with(|| nanofuzz_runtime::coverage::FileCoverage {
                    path,
                    s: HashMap::new(),
                    f: HashMap::new(),
                    b: HashMap::new(),
                });
        for (sid, count) in file_cov.s {
            *entry.s.entry(sid).or_insert(0) += count;
        }
        for (fnid, count) in file_cov.f {
            *entry.f.entry(fnid).or_insert(0) += count;
        }
        for (bid, arms) in file_cov.b {
            let base_arms = entry.b.entry(bid).or_insert_with(|| vec![0; arms.len()]);
            for (i, count) in arms.iter().enumerate() {
                if i < base_arms.len() {
                    base_arms[i] += count;
                } else {
                    base_arms.push(*count);
                }
            }
        }
    }
    base
} // fn: merge_coverage
