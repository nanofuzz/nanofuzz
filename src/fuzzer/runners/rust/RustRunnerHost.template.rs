use rmp_serde;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU32, Ordering};

#[cfg(unix)]
use std::os::unix::thread::JoinHandleExt;

#[cfg(any(target_os = "macos", target_os = "linux"))]
extern "C" {
    fn pthread_setcancelstate(state: i32, oldstate: *mut i32) -> i32;
    fn pthread_setcanceltype(type_: i32, oldtype: *mut i32) -> i32;
}
#[cfg(any(target_os = "macos", target_os = "linux"))]
const PTHREAD_CANCEL_ENABLE: i32 = 0;
#[cfg(any(target_os = "macos", target_os = "linux"))]
const PTHREAD_CANCEL_ASYNCHRONOUS: i32 = 1;

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
use libc::{
    pthread_setcancelstate, pthread_setcanceltype, PTHREAD_CANCEL_ASYNCHRONOUS,
    PTHREAD_CANCEL_ENABLE,
};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
extern "system" {
    fn TerminateThread(hThread: *mut std::ffi::c_void, dwExitCode: u32) -> i32;
}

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
        #[serde(rename = "isPanic", skip_serializing_if = "Option::is_none")]
        is_panic: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        stack: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cause: Option<nanofuzz_runtime::ExceptionCause>,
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
}

fn write_msg(msg: &[u8]) -> io::Result<()> {
    let mut s = io::stdout().lock();
    s.write_all(&(msg.len() as u32).to_be_bytes())?;
    s.write_all(msg)?;
    s.flush()
}

#[allow(unused_imports)]
use nanofuzz_runtime::block_on;

struct FileCoverageMeta {
    file_id: u32,
    path: &'static str,
    stmt_offset: usize,
    stmt_count: usize,
    fn_offset: usize,
    fn_count: usize,
    branch_arm_offset: usize,
    branch_arms: &'static [(u32, usize)],
}

const ATOMIC_ZERO: AtomicU32 = AtomicU32::new(0);

const TOTAL_STMTS: usize = /* __NANOFUZZ_TOTAL_STMTS__ */;
const TOTAL_FNS: usize = /* __NANOFUZZ_TOTAL_FNS__ */;
const TOTAL_BRANCH_ARMS: usize = /* __NANOFUZZ_TOTAL_BRANCH_ARMS__ */;

static STMT_HITS: [AtomicU32; TOTAL_STMTS] = [ATOMIC_ZERO; TOTAL_STMTS];
static FN_HITS: [AtomicU32; TOTAL_FNS] = [ATOMIC_ZERO; TOTAL_FNS];
static BRANCH_HITS: [AtomicU32; TOTAL_BRANCH_ARMS] = [ATOMIC_ZERO; TOTAL_BRANCH_ARMS];

static COVERAGE_FILES: &[FileCoverageMeta] = &[
    /* __NANOFUZZ_COVERAGE_FILES__ */
];

#[no_mangle]
pub extern "C" fn __nanofuzz_hit_stmt(file_id: u32, id: u32) {
    if let Some(file) = COVERAGE_FILES.get(file_id as usize) {
        let idx = id as usize;
        if idx < file.stmt_count {
            STMT_HITS[file.stmt_offset + idx].fetch_add(1, Ordering::Relaxed);
        }
    }
}

#[no_mangle]
pub extern "C" fn __nanofuzz_hit_fn(file_id: u32, id: u32) {
    if let Some(file) = COVERAGE_FILES.get(file_id as usize) {
        let idx = id as usize;
        if idx < file.fn_count {
            FN_HITS[file.fn_offset + idx].fetch_add(1, Ordering::Relaxed);
        }
    }
}

#[no_mangle]
pub extern "C" fn __nanofuzz_hit_branch(file_id: u32, branch_id: u32, arm_id: u32) {
    if let Some(file) = COVERAGE_FILES.get(file_id as usize) {
        let mut arm_offset = file.branch_arm_offset;
        for &(bid, arms_len) in file.branch_arms {
            if bid == branch_id {
                let aid = arm_id as usize;
                if aid < arms_len {
                    BRANCH_HITS[arm_offset + aid].fetch_add(1, Ordering::Relaxed);
                }
                return;
            }
            arm_offset += arms_len;
        }
    }
}

fn reset_coverage() {
    for hit in STMT_HITS.iter() {
        hit.store(0, Ordering::Relaxed);
    }
    for hit in FN_HITS.iter() {
        hit.store(0, Ordering::Relaxed);
    }
    for hit in BRANCH_HITS.iter() {
        hit.store(0, Ordering::Relaxed);
    }
}

fn take_coverage() -> HashMap<String, nanofuzz_runtime::coverage::FileCoverage> {
    let mut map = HashMap::new();
    for file in COVERAGE_FILES {
        let mut s = HashMap::new();
        for i in 0..file.stmt_count {
            let hits = STMT_HITS[file.stmt_offset + i].swap(0, Ordering::Relaxed);
            if hits > 0 {
                s.insert(i.to_string(), hits);
            }
        }

        let mut f = HashMap::new();
        for i in 0..file.fn_count {
            let hits = FN_HITS[file.fn_offset + i].swap(0, Ordering::Relaxed);
            if hits > 0 {
                f.insert(i.to_string(), hits);
            }
        }

        let mut b = HashMap::new();
        let mut arm_offset = file.branch_arm_offset;
        for &(branch_id, arm_count) in file.branch_arms {
            let mut arm_hits = Vec::with_capacity(arm_count);
            for arm in 0..arm_count {
                arm_hits.push(BRANCH_HITS[arm_offset + arm].swap(0, Ordering::Relaxed));
            }
            arm_offset += arm_count;
            b.insert(branch_id.to_string(), arm_hits);
        }

        map.insert(
            file.path.to_string(),
            nanofuzz_runtime::coverage::FileCoverage {
                path: file.path.to_string(),
                s,
                f,
                b,
            },
        );
    }
    map
}

enum InvocationResult<T> {
    Ok(T),
    Panic(Box<dyn std::any::Any + Send + 'static>),
    Timeout,
}

fn invoke_with_timeout<F, T>(f: F, timeout_ms: u64) -> InvocationResult<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        #[cfg(unix)]
        unsafe {
            pthread_setcancelstate(PTHREAD_CANCEL_ENABLE, std::ptr::null_mut());
            pthread_setcanceltype(PTHREAD_CANCEL_ASYNCHRONOUS, std::ptr::null_mut());
        }
        let res = catch_unwind(AssertUnwindSafe(f));
        let _ = tx.send(res);
    });

    if timeout_ms > 0 {
        match rx.recv_timeout(std::time::Duration::from_millis(timeout_ms)) {
            Ok(Ok(val)) => InvocationResult::Ok(val),
            Ok(Err(panic_box)) => InvocationResult::Panic(panic_box),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                #[cfg(unix)]
                unsafe {
                    libc::pthread_cancel(worker.as_pthread_t() as libc::pthread_t);
                }
                #[cfg(windows)]
                unsafe {
                    TerminateThread(worker.as_raw_handle() as *mut std::ffi::c_void, 0);
                }
                InvocationResult::Timeout
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                let err_box: Box<dyn std::any::Any + Send> =
                    Box::new("Thread disconnected".to_string());
                InvocationResult::Panic(err_box)
            }
        }
    } else {
        match rx.recv() {
            Ok(Ok(val)) => InvocationResult::Ok(val),
            Ok(Err(panic_box)) => InvocationResult::Panic(panic_box),
            Err(_) => {
                let err_box: Box<dyn std::any::Any + Send> =
                    Box::new("Thread disconnected".to_string());
                InvocationResult::Panic(err_box)
            }
        }
    }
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
                        is_panic: None,
                        stack: None,
                        cause: None,
                        validators: None,
                        coverage_data: None,
                    }],
                    seq: -1,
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

        let reps = if input.repetitions < 1 {
            1
        } else {
            input.repetitions
        };
        let mut results = Vec::with_capacity(reps);

        for _ in 0..reps {
            reset_coverage();

            let thread_input = input.clone();
            let put_res = invoke_with_timeout(
                move || -> Result<Vec<serde_json::Value>, String> {
                    let input = thread_input;
                    let mut values = Vec::with_capacity(1);
                    /* __NANOFUZZ_ARG_CONVERSIONS__ */
                    let json_val = { /* __NANOFUZZ_FN_CALL__ */ };
                    values.push(json_val);
                    Ok(values)
                },
                input.timeout,
            );

            match put_res {
                InvocationResult::Ok(Ok(values)) => {
                    let is_exception = false;
                    let is_timeout = false;
                    let panic_msg_str = String::new();
                    /* __NANOFUZZ_VALIDATORS__ */
                    let final_cov = take_coverage();
                    let val = values.into_iter().next().unwrap_or(serde_json::Value::Null);
                    results.push(RunnerResultItemPayload::Value {
                        value: val,
                        validators: validators_res,
                        coverage_data: Some(final_cov),
                    });
                }
                InvocationResult::Ok(Err(deser_err)) => {
                    let final_cov = take_coverage();
                    results.push(RunnerResultItemPayload::Error {
                        name: "DeserializationError".to_string(),
                        message: deser_err,
                        source: "put",
                        is_panic: Some(false),
                        stack: None,
                        cause: None,
                        validators: None,
                        coverage_data: Some(final_cov),
                    });
                }
                InvocationResult::Panic(panic_err) => {
                    if let Some(assump) =
                        panic_err.downcast_ref::<nanofuzz_runtime::UnsatisfiedAssumption>()
                    {
                        let final_cov = take_coverage();
                        results.push(RunnerResultItemPayload::Skip {
                            message: assump.message.clone(),
                            coverage_data: Some(final_cov),
                        });
                    } else {
                        let is_exception = true;
                        let is_timeout = false;
                        let values: Vec<serde_json::Value> = Vec::new();
                        let panic_msg_str = panic_err
                            .downcast_ref::<String>()
                            .cloned()
                            .or_else(|| {
                                panic_err
                                    .downcast_ref::<&'static str>()
                                    .map(|s| s.to_string())
                            })
                            .unwrap_or_else(|| "panic".to_string());
                        /* __NANOFUZZ_VALIDATORS__ */
                        let final_cov = take_coverage();
                        results.push(RunnerResultItemPayload::Error {
                            name: "Panic".to_string(),
                            message: panic_msg_str,
                            source: "put",
                            is_panic: Some(true),
                            stack: None,
                            cause: None,
                            validators: validators_res,
                            coverage_data: Some(final_cov),
                        });
                    }
                }
                InvocationResult::Timeout => {
                    let is_exception = false;
                    let is_timeout = true;
                    let panic_msg_str = String::new();
                    let values: Vec<serde_json::Value> = Vec::new();
                    /* __NANOFUZZ_VALIDATORS__ */
                    let final_cov = take_coverage();
                    results.push(RunnerResultItemPayload::Timeout {
                        validators: validators_res,
                        coverage_data: Some(final_cov),
                    });
                }
            }
        }

        let response = RunnerResultPayload {
            results,
            seq: input.seq,
        };

        let msg_bytes = match rmp_serde::to_vec_named(&response) {
            Ok(bytes) => bytes,
            Err(e) => {
                let err_resp = RunnerResultPayload {
                    results: vec![RunnerResultItemPayload::Error {
                        name: "SerializationError".to_string(),
                        message: format!("Serialization failure: {}", e),
                        source: "host",
                        is_panic: None,
                        stack: None,
                        cause: None,
                        validators: None,
                        coverage_data: None,
                    }],
                    seq: input.seq,
                };
                rmp_serde::to_vec_named(&err_resp).unwrap_or_default()
            }
        };
        write_msg(&msg_bytes)?;
    }

    Ok(())
}
