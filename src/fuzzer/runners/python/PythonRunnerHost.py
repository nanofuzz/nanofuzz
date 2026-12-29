# autopep8: off
import sys

# Temporarily isolate sys.path during host startup so host dependencies
# (logging, asyncio, coverage, etc.) resolve from standard library / site-packages
# rather than being shadowed by user project files (e.g. a user logging.py in PYTHONPATH).
_bootstrap_orig_sys_path = list(sys.path)
_base_p = sys.base_prefix.replace("\\", "/").rstrip("/").lower()
_pref_p = sys.prefix.replace("\\", "/").rstrip("/").lower()
_script_dir = sys.path[0] if sys.path else ""

_stdlib_paths = []
for _p in sys.path[1:]:
    _norm_p = _p.replace("\\", "/").rstrip("/").lower()
    if _p and (_norm_p.startswith(_base_p) or _norm_p.startswith(_pref_p)):
        _stdlib_paths.append(_p)

sys.path = ([_script_dir] if _script_dir else []) + _stdlib_paths

from typing import Any, Literal, List, Tuple, Union, TypedDict, NotRequired, Optional, cast
import signal

# Ignore SIGINT in child runner host; lifecycle is managed exclusively by parent process
try:
    signal.signal(signal.SIGINT, signal.SIG_IGN)
except Exception:
    pass


def _send_heartbeat_byte() -> None:
    _HEARTBEAT_BYTES = b'\x00\x00\x00\x06\xa5HEART'
    if sys.__stdout__ is not None and hasattr(sys.__stdout__, "buffer"):
        try:
            sys.__stdout__.buffer.write(_HEARTBEAT_BYTES)
            sys.__stdout__.buffer.flush()
        except Exception:
            pass


# Send an immediate heartbeat as early as possible during startup
# so parent process timeout timer is reset while modules load.
_send_heartbeat_byte()


import threading


class HostHeartbeat:
    """Sends periodic startup heartbeat messages to the parent process.
    Capped at max_heartbeats (default 1000).
    Runs as a daemon thread and stops when stop() is called.
    """

    def __init__(self):
        self.stop_event = threading.Event()
        self.thread = None

    def start(self):
        def _worker():
            while not self.stop_event.wait(timeout=0.25):
                _send_heartbeat_byte()

        self.thread = threading.Thread(target=_worker, daemon=True)
        self.thread.start()

    def stop(self):
        self.stop_event.set()


_startup_hb = HostHeartbeat()
_startup_hb.start()


from contextlib import redirect_stdout, contextmanager
import importlib.util
import os
import io
import json
import struct
import logging
import random
import tempfile
import traceback
import uuid
import ctypes
import sysconfig
import inspect
import asyncio
import time


# autopep8: on
# ---------------------------------------------------------------------------
# Bootstrap NaNofuzz Vendor Dependencies (_nanofuzz_python)
# ---------------------------------------------------------------------------
_VENDOR_DIR = os.path.join(os.path.dirname(
    os.path.realpath(__file__)), "_nanofuzz_python")

_sys_modules_before = set(sys.modules.keys())

if os.path.exists(_VENDOR_DIR):
    sys.path.insert(0, _VENDOR_DIR)

try:
    import msgpack
    import coverage
    from coverage.bytecode import BranchArcResolver, bytes_to_lines
except ModuleNotFoundError as e:
    print(f"ERROR {e}")
    exit(3)
finally:
    # Remove _VENDOR_DIR from sys.path so PUT (Program Under Test) cannot import from it
    sys.path = [p for p in sys.path if os.path.realpath(
        p) != os.path.realpath(_VENDOR_DIR)]

# Restore original user sys.path (including PYTHONPATH entries) now that host dependencies are loaded
_clean_user_paths = [p for p in _bootstrap_orig_sys_path if os.path.realpath(
    p) != os.path.realpath(_VENDOR_DIR)]
sys.path = _clean_user_paths

_NANOFUZZ_VENDOR_MODULE_NAMES = set(sys.modules.keys()) - _sys_modules_before

_nanofuzz_sys_modules = {
    name: sys.modules[name]
    for name in _NANOFUZZ_VENDOR_MODULE_NAMES
}

_put_sys_modules: dict[str, Any] = {}


@contextmanager
def isolate_put_environment():
    """
    Context manager that swaps sys.modules during PUT (Program Under Test)
    execution so that PUT imports own copies of vendor dependencies (like msgpack/coverage).
    Restores NaNofuzz host copies when host code runs.
    """
    global _put_sys_modules, _nanofuzz_sys_modules

    # Entering PUT context: stash host modules and insert PUT modules if present
    for name in _NANOFUZZ_VENDOR_MODULE_NAMES:
        curr = sys.modules.get(name)
        if curr is not None and curr is not _nanofuzz_sys_modules.get(name):
            _put_sys_modules[name] = curr

        if name in _put_sys_modules:
            sys.modules[name] = _put_sys_modules[name]
        else:
            sys.modules.pop(name, None)

    try:
        yield
    finally:
        # Exiting PUT context: stash PUT modules and restore NaNofuzz host modules
        for name in _NANOFUZZ_VENDOR_MODULE_NAMES:
            curr = sys.modules.get(name)
            if curr is not None and curr is not _nanofuzz_sys_modules.get(name):
                _put_sys_modules[name] = curr

            if name in _nanofuzz_sys_modules:
                sys.modules[name] = _nanofuzz_sys_modules[name]
            else:
                sys.modules.pop(name, None)


class CollectOptions(TypedDict):
    coverageData: NotRequired[Literal[True]]
    debugData: NotRequired[Literal[True]]


class RunnerInput(TypedDict):
    args: List[Any]
    seq: int
    repetitions: int
    timeout: int
    validators: List[str]
    env: dict[str, str]
    collect: NotRequired[CollectOptions]


class CoverageHitsMap(TypedDict):
    path: str
    statementMap: dict[str, dict[str, Any]]
    fnMap: dict[str, dict[str, Any]]
    branchMap: dict[str, dict[str, Any]]
    s: dict[str, int]
    f: dict[str, int]
    b: dict[str, list[int]]


class CoverageHits(TypedDict):
    s: dict[str, int]
    f: dict[str, int]
    b: dict[str, list[int]]


class RunnerResultItem(TypedDict, total=False):
    tag: Literal["value", "error", "skip", "timeout"]
    value: Any
    name: str
    message: str
    stack: str
    source: Literal["put", "host"]
    coverageData: dict[str, CoverageHits]
    validators: dict[str, Any]


class RunnerResult(TypedDict):
    results: List[RunnerResultItem]
    seq: int
    runTime: float


class RunnerErrorResult(TypedDict, total=False):
    tag: Literal["error"]
    name: str
    message: str
    stack: str
    source: Literal["put", "host"]
    seq: int
    runTime: float
    coverageData: dict[str, CoverageHitsMap]
    validators: dict[str, Any]


pid = os.getpid()
real_stdout = (
    sys.__stdout__.buffer
    if sys.__stdout__ is not None
    else sys.stdout.buffer
)

_tracer_running = False


class PutTimeoutException(BaseException):
    """Raised in the main thread when a test execution times out."""
    pass


_loop: Optional[asyncio.AbstractEventLoop] = None


def get_event_loop() -> asyncio.AbstractEventLoop:
    global _loop
    if _loop is None or _loop.is_closed():
        _loop = asyncio.new_event_loop()
        asyncio.set_event_loop(_loop)
    return _loop


def run_coroutine_with_timeout(coro: Any, timeout_ms: int) -> Any:
    """Runs a coroutine to completion in the event loop with timeout handling and cleanup."""
    loop = get_event_loop()

    async def _waiter():
        if timeout_ms > 0:
            return await asyncio.wait_for(coro, timeout=timeout_ms / 1000.0)
        return await coro

    try:
        return loop.run_until_complete(_waiter())
    except (asyncio.TimeoutError, TimeoutError, asyncio.CancelledError):
        raise PutTimeoutException("Coroutine execution timed out")
    finally:
        # Cancel any orphan background tasks created during coroutine execution
        try:
            pending = [t for t in asyncio.all_tasks(loop) if not t.done()]
            if pending:
                for task in pending:
                    task.cancel()
                loop.run_until_complete(
                    asyncio.gather(*pending, return_exceptions=True)
                )
        except Exception:
            pass


def _raise_async_exception(target_thread_id: int, exception_cls: type) -> None:
    """Injects an exception asynchronously into a CPython thread."""
    ret = ctypes.pythonapi.PyThreadState_SetAsyncExc(
        ctypes.c_ulong(target_thread_id),
        ctypes.py_object(exception_cls)
    )
    if ret > 1:
        # Revert if more than one thread was affected
        ctypes.pythonapi.PyThreadState_SetAsyncExc(
            ctypes.c_ulong(target_thread_id), None)


def call_with_timeout(fn: Any, args: List[Any], timeout_ms: int) -> Any:
    """Executes fn(*args) with an in-process timeout across Mac, Linux, and Windows, supporting async coroutines."""
    if inspect.iscoroutinefunction(fn):
        coro = fn(*args)
        return run_coroutine_with_timeout(coro, timeout_ms)

    if not timeout_ms or timeout_ms <= 0:
        res = fn(*args)
        if inspect.iscoroutine(res):
            return run_coroutine_with_timeout(res, timeout_ms)
        return res

    main_thread_id = threading.get_ident()
    timer = threading.Timer(
        timeout_ms / 1000.0,
        _raise_async_exception,
        args=(main_thread_id, PutTimeoutException)
    )
    timer.start()
    try:
        res = fn(*args)
        if inspect.iscoroutine(res):
            timer.cancel()
            return run_coroutine_with_timeout(res, timeout_ms)
        return res
    finally:
        timer.cancel()


def is_module_of_package(filename: str, modulename: str) -> bool:
    """
    Returns True if `filename`'s module name, `modulename`, has a package in it
    (e.g., `mypkg.target`), rather than being the file's name alone (e.g.,
    `target` for `target.py`). See PythonModule.ts.
    """
    return modulename != os.path.splitext(os.path.basename(filename))[0]


class PutLoadHostError(Exception):
    """The host cannot load the PUT's module (as opposed to the PUT failing)"""


def load_module_from_file(filename: str, modulename: str) -> Any:
    """
    Loads `filename` directly from the file, as module `modulename`, or under
    another name if that one is taken (e.g., `logging` for a `logging.py`)
    """
    load_modulename = (
        f"_nanofuzz_put_{modulename}"
        if (hasattr(sys, "stdlib_module_names") and modulename in sys.stdlib_module_names) or modulename in sys.modules
        else modulename
    )
    spec = importlib.util.spec_from_file_location(load_modulename, filename)
    if spec is None:
        raise PutLoadHostError(f"Could not import python module: {filename}")
    if spec.loader is None:
        raise PutLoadHostError(f"Could not load python module: {filename}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[load_modulename] = module
    spec.loader.exec_module(module)
    return module


def loadPythonFn(filename: str, modulename: str, fn: str) -> Tuple[Union[RunnerErrorResult, None], Any]:
    try:
        with redirect_stdout(io.StringIO()):
            with isolate_put_environment():
                if is_module_of_package(filename, modulename):
                    module = importlib.import_module(modulename)
                else:
                    module = load_module_from_file(filename, modulename)
        target = getattr(module, fn)
        if not callable(target):
            return (RunnerErrorResult(
                tag="error",
                name="PythonRunnerHostError",
                message=f"'{fn}' is not callable in {filename}",
                source="host",
                seq=-1
            ), None)
        return (None, target)
    except PutLoadHostError as e:
        return (RunnerErrorResult(
            tag="error",
            name="PythonRunnerHostError",
            message=str(e),
            source="host",
            seq=-1
        ), None)
    except (Exception, SystemExit) as e:
        return (RunnerErrorResult(
            tag="error",
            name="PythonPutLoadError",
            message=str(e),
            source="put",
            stack=traceback.format_exc(),
            seq=-1
        ), None)


def unwrap_jsonn(val: Any) -> Any:
    """Unwraps JSONN-encoded objects (e.g. BigInt, Uint8Array, Map, Set, undefined)
    from their wire format into native Python objects.
    """
    PlaceHolderValueKey = "____JSONN____61581952310____VALUE____"
    PlaceHolderBigIntKey = "____JSONN____61581952310____BIGINT____"
    PlaceHolderUint8ArrayKey = "____JSONN____61581952310____UINT8ARRAY____"
    PlaceHolderMapKey = "____JSONN____61581952310____MAP____"
    PlaceHolderSetKey = "____JSONN____61581952310____SET____"
    UndefinedValue = "__undefined__"

    if isinstance(val, dict):
        if val.get(PlaceHolderValueKey) == UndefinedValue:
            return None
        if PlaceHolderBigIntKey in val:
            return int(val[PlaceHolderBigIntKey])
        if PlaceHolderUint8ArrayKey in val:
            return bytes(val[PlaceHolderUint8ArrayKey])
        if PlaceHolderMapKey in val:
            raw_entries = val[PlaceHolderMapKey]
            if isinstance(raw_entries, list):
                return {
                    unwrap_jsonn(k): unwrap_jsonn(v)
                    for entry in raw_entries
                    if isinstance(entry, list) and len(entry) == 2
                    for k, v in [entry]
                }
            return {}
        if PlaceHolderSetKey in val:
            raw_values = val[PlaceHolderSetKey]
            if isinstance(raw_values, list):
                return [unwrap_jsonn(x) for x in raw_values]
            return []
        return {k: unwrap_jsonn(v) for k, v in val.items()}
    if isinstance(val, list):
        return [unwrap_jsonn(x) for x in val]
    return val


_input_buf = bytearray()


def get_inputs() -> RunnerInput:
    """Reads a length-prefixed msgpack message from stdin and decodes it as RunnerInput."""
    global _input_buf
    logging.debug(f"[{pid}] Waiting for input")
    while True:
        if len(_input_buf) >= 4:
            length = struct.unpack('>I', _input_buf[:4])[0]
            if len(_input_buf) >= 4 + length:
                payload = bytes(_input_buf[4:4 + length])
                del _input_buf[:4 + length]
                raw_input: RunnerInput = msgpack.unpackb(payload, raw=False)
                input_data = unwrap_jsonn(raw_input)
                logging.debug(f"[{pid}]  - Parsed ok")
                return input_data

        chunk = getattr(sys.stdin.buffer, "read1")(65536)
        if not chunk:
            break
        _input_buf.extend(chunk)

    raise Exception("stdin closed")


_norm_path_cache: dict[str, str] = {}


def get_norm_path(path_str: str) -> str:
    """Memoizes os.path.normcase(os.path.realpath(path_str)) to avoid repeated stat() calls."""
    if path_str not in _norm_path_cache:
        try:
            _norm_path_cache[path_str] = os.path.normcase(
                os.path.realpath(path_str))
        except Exception:
            _norm_path_cache[path_str] = path_str
    return _norm_path_cache[path_str]


_measured_key_cache: dict[str, Union[str, None]] = {}


def measured_key(data, filename: str) -> Union[str, None]:
    """
    Returns the key under which coverage.py recorded `filename`, or None if
    the file was not measured.

    Note: `CoverageData.lines()`/`.arcs()` return None (not an error) when
    `filename` does not exactly match the recorded key, so fall back to
    matching against the measured files by resolved path.
    """
    if filename in _measured_key_cache:
        return _measured_key_cache[filename]

    measured = data.measured_files()
    if filename in measured:
        _measured_key_cache[filename] = filename
        return filename

    target = get_norm_path(filename)
    for m in measured:
        if get_norm_path(m) == target:
            _measured_key_cache[filename] = m
            return m

    _measured_key_cache[filename] = None
    return None


def coverage_lines(cov: coverage.Coverage, filename: str) -> List[int]:
    """
    Returns the sorted line numbers executed since the last `cov.erase()`.
    """
    data = cov.get_data()
    key = measured_key(data, filename)
    return sorted(data.lines(key) or []) if key else []


def coverage_arcs(cov: coverage.Coverage, filename: str) -> List[List[int]]:
    """
    Returns the sorted arcs (line transitions) taken since the last
    `cov.erase()`, as `[from, to]` pairs.
    """
    data = cov.get_data()
    key = measured_key(data, filename)
    if key is None:
        return []
    return sorted([src, dest] for src, dest in (data.arcs(key) or []))


def report_lines(entry: dict) -> List[int]:
    """
    Returns the executable lines of a JSON report entry. coverage.py splits
    these into executed and missing, whose union is every line it can measure.
    """
    return sorted(set(entry.get("executed_lines", []))
                  | set(entry.get("missing_lines", [])))


def report_branch_arcs(entry: dict) -> List[List[int]]:
    """
    Returns every branch arc of a JSON report entry as `[from, to]` pairs,
    taken or not.

    Only lines with more than one exit contribute arcs here, so this is exactly
    the set of branches
    """
    arcs = {tuple(arc) for arc in entry.get("executed_branches", [])}
    arcs |= {tuple(arc) for arc in entry.get("missing_branches", [])}
    return sorted([src, dest] for src, dest in arcs)


def static_functions(entry: dict) -> List[dict]:
    """
    Returns each function in a JSON report entry as
    `{name, declLine, startLine, endLine, lines}`. Keys are camelCase because
    this is wire format, consumed by the TypeScript runner.

    `declLine` is the `def` line. `lines` holds the function's own executable
    lines: coverage.py attributes lines per function, so lines belonging to a
    nested function are not charged to its parent. `startLine`/`endLine`
    bound those lines.

    Methods are named `Class.method`. coverage.py also reports the module-level
    code as a region with an empty name; that is not a function, so it is
    skipped.
    """
    functions: List[dict] = []
    for name, fn in entry.get("functions", {}).items():
        lines = report_lines(fn)
        if not name or not lines:
            continue
        functions.append({
            "name": name,
            "declLine": fn.get("start_line", lines[0]),
            "startLine": lines[0],
            "endLine": lines[-1],
            "lines": lines,
        })
    return sorted(functions, key=lambda f: (f["startLine"], f["endLine"]))


def static_branches(entry: dict) -> List[dict]:
    """
    Returns the branch points of a JSON report entry: each line with more than
    one exit, and every destination it can reach.

    Each destination carries both `dest`, the raw arc target used to match
    against the executed arcs from `coverage_arcs`, and `line`, where to
    display it. coverage.py uses non-positive `dest` values to mean "left the
    enclosing scope" (e.g. an `if` whose body returns); those have no line of
    their own, so they display on the branch line.
    """
    exits_by_line: dict = {}
    for src, dest in report_branch_arcs(entry):
        exits_by_line.setdefault(src, []).append(dest)

    return [
        {
            "line": line,
            "exits": [
                {"dest": dest, "line": dest if dest > 0 else line}
                for dest in sorted(exits_by_line[line])
            ],
        }
        for line in sorted(exits_by_line)
    ]


def static_coverage(cov: coverage.Coverage, filename: str) -> dict:
    """
    Single-file wrapper for static_coverage_all.
    """
    res = static_coverage_all(cov, [filename])
    return res.get(filename, {"executable": [], "functions": [], "branches": []})


def static_coverage_all(cov: coverage.Coverage, filenames: List[str]) -> dict[str, dict]:
    """
    Returns the PUT's static coverage structure for all filenames: every executable line,
    every function, and every branch point. These are the denominators for coverage
    and are stable for the whole run, so the caller sends them once rather than
    with every result.

    Analyzes all files in a single batched json_report call for maximum performance.
    """
    empty = {"executable": [], "functions": [], "branches": []}
    if not filenames:
        return {}

    # coverage.py reports branch data only once its data is arc-flavored, which
    # normally happens when the first arcs are recorded. Mark all filenames explicitly.
    cov.get_data().add_arcs({f: set() for f in filenames})

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            outfile = os.path.join(tmpdir, "coverage.json")
            cov.json_report(morfs=filenames, outfile=outfile)
            with open(outfile, encoding="utf-8") as f:
                report = json.load(f)
    except coverage.CoverageException as e:
        logging.debug(f"[{pid}] coverage.py could not analyze files: {e}")
        return {f: dict(empty) for f in filenames}

    files = report.get("files", {})
    files_by_norm = {get_norm_path(k): v for k, v in files.items()}

    res = {}
    for f in filenames:
        entry = files.get(f) or files_by_norm.get(get_norm_path(f))
        if entry:
            res[f] = {
                "executable": report_lines(entry),
                "functions": static_functions(entry),
                "branches": static_branches(entry),
            }
        else:
            res[f] = dict(empty)
    return res


# =====================================================================
# Coverage Schemas & sys.monitoring (PEP 669) Dynamic Tracer
# =====================================================================

class FileCoverageSchema:
    """Compiles static coverage metadata for a single file into Istanbul-compatible
    statement, function, and branch templates. Provides bidirectional mappings
    between source line/arc locations and 0-based template indices for O(1) hit recording.
    """

    def __init__(self, filename: str, info: dict):
        self.filename = filename
        self.norm_filename = get_norm_path(filename)

        executable = info.get("executable", [])
        self.statement_map = {}
        self.line_to_sidx = {}
        self.s_template = {}
        for i, line in enumerate(sorted(executable)):
            sidx = str(i)
            self.statement_map[sidx] = {
                "start": {"line": line, "column": 0},
                "end": {"line": line, "column": 999},
            }
            self.line_to_sidx[line] = sidx
            self.s_template[sidx] = 0

        functions = info.get("functions", [])
        self.fn_map = {}
        self.fn_name_to_idx = {}
        self.fn_template = {}
        for i, fn in enumerate(functions):
            fn_idx = str(i)
            self.fn_map[fn_idx] = {
                "name": fn["name"],
                "decl": {"start": {"line": fn["declLine"], "column": 0}, "end": {"line": fn["declLine"], "column": 999}},
                "loc": {"start": {"line": fn["startLine"], "column": 0}, "end": {"line": fn["endLine"], "column": 999}},
                "line": fn["declLine"],
            }
            self.fn_name_to_idx[fn["name"]] = fn_idx
            self.fn_template[fn_idx] = 0

        branches = info.get("branches", [])
        self.branch_map = {}
        self.b_template = {}
        self.arc_to_bidx = {}
        for i, branch in enumerate(branches):
            b_idx = str(i)
            src_line = branch["line"]
            exits = branch.get("exits", [])
            self.branch_map[b_idx] = {
                "loc": {"start": {"line": src_line, "column": 0}, "end": {"line": src_line, "column": 999}},
                "type": "branch",
                "locations": [
                    {"start": {"line": exit["line"], "column": 0}, "end": {
                        "line": exit["line"], "column": 999}}
                    for exit in exits
                ],
                "line": src_line,
            }
            self.b_template[b_idx] = [0] * len(exits)
            for arm_idx, exit in enumerate(exits):
                self.arc_to_bidx[(src_line, exit["dest"])] = (b_idx, arm_idx)


def build_coverage_file_map(schemas: dict[str, FileCoverageSchema]) -> dict[str, CoverageHitsMap]:
    """Constructs a clean baseline Istanbul CoverageMapData dictionary for all monitored
    files, containing empty/zeroed statement, function, and branch hit maps.
    """
    cov_map: dict[str, CoverageHitsMap] = {}
    for filename, s in schemas.items():
        cov_map[filename] = {
            "path": filename,
            "statementMap": s.statement_map,
            "fnMap": s.fn_map,
            "branchMap": s.branch_map,
            "s": dict(s.s_template),
            "f": dict(s.fn_template),
            "b": {k: list(v) for k, v in s.b_template.items()},
        }
    return cov_map


VALID_COVERAGE_SCOPES = ("project", "project directimports")


def is_under(root: str, path: str) -> bool:
    """
    Returns whether `path` is `root` or sits beneath it.
    """
    root = os.path.normcase(root).rstrip(os.sep)
    path = os.path.normcase(path)
    return path == root or path.startswith(root + os.sep)


def program_files(
    filename: str,
    coverage_scope: str = "project",
    direct_packages: Optional[List[str]] = None,
    source_root: Optional[str] = None,
) -> List[str]:
    """
    Returns the files the program under test is made of based on three groups:
    - Group A: Local project directory tree (`is_under(root, modfile)`).
    - Group C: Python standard library & virtualenv internals (`stdlib_path` or `.venv`/`venv`/`env`/`__pycache__`).
    - Group B: 3rd-party packages (anything that is neither Group A nor Group C).

    Coverage Scopes:
    - "project" (default): Group A only.
    - "project directimports": Group A + Group B packages whose top-level package name is in `direct_packages`.
    """
    if coverage_scope not in VALID_COVERAGE_SCOPES:
        raise ValueError(
            f"Invalid coverage_scope '{coverage_scope}'. Allowed values: {VALID_COVERAGE_SCOPES}"
        )
    root = os.path.realpath(
        source_root) if source_root else os.path.dirname(filename)

    # Explicit file whitelist override (e.g. CLI or benchmark harness targeting a specific PUT file)
    include_env = os.environ.get("NANOFUZZ_COVERAGE_INCLUDE_FILES")
    if include_env:
        raw_includes = json.loads(include_env)
        target_files = [
            os.path.realpath(f) if os.path.isabs(
                f) else os.path.realpath(os.path.join(root, f))
            for f in raw_includes
        ]
        existing_targets = [f for f in target_files if os.path.exists(f)]
        if existing_targets:
            return sorted(existing_targets)

    stdlib_path = os.path.normcase(
        os.path.realpath(sysconfig.get_path("stdlib")))

    direct_pkg_set = set(direct_packages) if direct_packages else set()
    direct_pkg_lower = {p.lower() for p in direct_pkg_set}

    files = {filename}
    all_modules = list(sys.modules.values()) + list(_put_sys_modules.values())
    for module in all_modules:
        modfile = getattr(module, "__file__", None)
        if not modfile or os.path.splitext(modfile)[1] != ".py":
            continue
        if not os.path.isabs(modfile):
            modfile = os.path.join(root, modfile)
        modfile = os.path.realpath(modfile)
        parts = modfile.split(os.sep)
        parts_lower = [p.lower() for p in parts]

        # Always ignore bytecode cache and nanofuzz vendor dir
        if "__pycache__" in parts_lower or "_nanofuzz_python" in parts_lower:
            continue

        is_site_pkg = "site-packages" in parts_lower or "dist-packages" in parts_lower
        is_venv_internal = any(p in (".venv", "venv", "env")
                               for p in parts_lower) and not is_site_pkg
        is_stdlib = os.path.normcase(modfile).startswith(
            stdlib_path) and not is_site_pkg

        # Group C: Exclude Python Standard Library and virtualenv internals
        if is_venv_internal or is_stdlib:
            continue

        # Group A: Local project files
        if not is_site_pkg and is_under(root, modfile):
            files.add(modfile)
            continue

        # Group B: 3rd-party packages (everything else: site-packages, dist-packages, build/extension, etc.)
        if "directimports" in coverage_scope:
            mod_name = getattr(module, "__name__", "")
            top_pkg = mod_name.split(".")[0] if mod_name else ""

            pkg_from_path = ""
            if "site-packages" in parts_lower:
                idx = parts_lower.index("site-packages")
                pkg_from_path = parts[idx + 1] if idx + 1 < len(parts) else ""
            elif "dist-packages" in parts_lower:
                idx = parts_lower.index("dist-packages")
                pkg_from_path = parts[idx + 1] if idx + 1 < len(parts) else ""

            if (top_pkg and top_pkg.lower() in direct_pkg_lower) or (pkg_from_path and pkg_from_path.lower() in direct_pkg_lower):
                files.add(modfile)

    return sorted(files)


_file_to_idx: dict[str, int] = {}


def init_file_to_idx(pgm_files: List[str]) -> None:
    """Initializes the cached file-path-to-index mapping dictionary (_file_to_idx)
    using both raw paths and normalized realpaths for fast O(1) index lookups.
    """
    global _file_to_idx
    _file_to_idx = {f: i for i, f in enumerate(pgm_files)}
    for i, f in enumerate(pgm_files):
        try:
            _file_to_idx[get_norm_path(f)] = i
        except Exception:
            pass


_file_schemas: dict[str, FileCoverageSchema] = {}
_file_lookup: dict[str, str] = {}
_code_resolvers: dict[int, Any] = {}
_mon_s_hits: dict[str, dict[str, int]] = {}
_mon_f_hits: dict[str, dict[str, int]] = {}
_mon_b_hits: dict[str, dict[str, list[int]]] = {}
_monitoring_active = False

TOOL_ID = sys.monitoring.COVERAGE_ID


def _sysmon_on_line(code: Any, line: int) -> Optional[Any]:
    """PEP 669 sys.monitoring callback for LINE events.
    Records statement hits for monitored files; returns sys.monitoring.DISABLE for unmonitored code.
    """
    fn = code.co_filename
    norm = _file_lookup.get(fn)
    if norm is None:
        try:
            rn = get_norm_path(fn)
            if rn in _file_schemas:
                norm = rn
                _file_lookup[fn] = norm
        except Exception:
            pass
    if norm is not None:
        s = _file_schemas[norm]
        sidx = s.line_to_sidx.get(line)
        if sidx is not None:
            _mon_s_hits[norm][sidx] += 1
    else:
        return sys.monitoring.DISABLE


def _sysmon_on_start(code: Any, offset: int) -> Optional[Any]:
    """PEP 669 sys.monitoring callback for PY_START events.
    Records function entry hits for monitored files; returns sys.monitoring.DISABLE for unmonitored code.
    """
    fn = code.co_filename
    norm = _file_lookup.get(fn)
    if norm is None:
        try:
            rn = get_norm_path(fn)
            if rn in _file_schemas:
                norm = rn
                _file_lookup[fn] = norm
        except Exception:
            pass
    if norm is not None:
        s = _file_schemas[norm]
        fn_idx = s.fn_name_to_idx.get(code.co_name)
        if fn_idx is not None:
            _mon_f_hits[norm][fn_idx] += 1
    else:
        return sys.monitoring.DISABLE


def _sysmon_on_branch(code: Any, b_off: int, d_off: int) -> Optional[Any]:
    """PEP 669 sys.monitoring callback for BRANCH events.
    Resolves bytecode branch offsets to source line arcs via BranchArcResolver and records branch arm hits.
    """
    fn = code.co_filename
    norm = _file_lookup.get(fn)
    if norm is None:
        try:
            rn = get_norm_path(fn)
            if rn in _file_schemas:
                norm = rn
                _file_lookup[fn] = norm
        except Exception:
            pass
    if norm is not None:
        s = _file_schemas[norm]
        cid = id(code)
        r = _code_resolvers.get(cid)
        if r is None:
            r = BranchArcResolver(code, bytes_to_lines(code), {})
            _code_resolvers[cid] = r
        arc = r.resolve(b_off, d_off)
        if arc:
            target = s.arc_to_bidx.get(arc)
            if target is not None:
                _mon_b_hits[norm][target[0]][target[1]] += 1
    else:
        return sys.monitoring.DISABLE


def init_sys_monitoring(schemas: dict[str, FileCoverageSchema]) -> None:
    """Initializes and registers PEP 669 sys.monitoring callbacks for LINE, PY_START,
    and BRANCH events using sys.monitoring.COVERAGE_ID.
    """
    global _file_schemas, _file_lookup, _code_resolvers
    _file_schemas = schemas
    _file_lookup = {}
    for f in schemas:
        _file_lookup[f] = f
        try:
            _file_lookup[get_norm_path(f)] = f
        except Exception:
            pass
    _code_resolvers = {}
    sys.monitoring.use_tool_id(TOOL_ID, "nanofuzz")
    sys.monitoring.set_events(
        TOOL_ID,
        sys.monitoring.events.PY_START
        | sys.monitoring.events.LINE
        | sys.monitoring.events.BRANCH,
    )
    sys.monitoring.register_callback(
        TOOL_ID, sys.monitoring.events.LINE, _sysmon_on_line)
    sys.monitoring.register_callback(
        TOOL_ID, sys.monitoring.events.PY_START, _sysmon_on_start)
    sys.monitoring.register_callback(
        TOOL_ID, sys.monitoring.events.BRANCH, _sysmon_on_branch)


def reset_sys_monitoring_hits() -> None:
    """Resets active statement, function, and branch hit maps to baseline zeroes
    prior to executing an isolated test repetition.
    """
    global _mon_s_hits, _mon_f_hits, _mon_b_hits
    _mon_s_hits = {f: dict(s.s_template) for f, s in _file_schemas.items()}
    _mon_f_hits = {f: dict(s.fn_template) for f, s in _file_schemas.items()}
    _mon_b_hits = {
        f: {k: list(v) for k, v in s.b_template.items()}
        for f, s in _file_schemas.items()
    }


def take_sys_monitoring_coverage() -> dict[str, CoverageHits]:
    """Extracts an independent, non-aliased snapshot of execution coverage hits
    capturing exact statement, function, and branch frequencies for the completed repetition
    without redundant static AST maps.
    """
    snapshot: dict[str, CoverageHits] = {}
    for f, s in _file_schemas.items():
        snapshot[f] = {
            "s": dict(_mon_s_hits.get(f, s.s_template)),
            "f": dict(_mon_f_hits.get(f, s.fn_template)),
            "b": {k: list(v) for k, v in _mon_b_hits.get(f, s.b_template).items()},
        }
    return snapshot


# =====================================================================
# Argument Transformation & Output Sanitization
# =====================================================================

def transform_arg(val: Any, hint: Any, arg_index: int = 0) -> Any:
    """Transforms wire-format input arguments into native Python types expected by the target PUT
    (e.g., PRNG functions, UUIDs, byte arrays, decimals).
    """
    if isinstance(val, dict) and val.get("__nanofuzz_type") == "prng":
        raw_seed = val.get("seed")
        if raw_seed is not None and (not isinstance(raw_seed, str) or len(raw_seed) > 0):
            seed = raw_seed if isinstance(
                raw_seed, (int, float, str, bytes, bytearray)) else str(raw_seed)
            return random.Random(seed).random
        return random.random

    if val is None:
        return None

    if hint == "uuid":
        if isinstance(val, str):
            if len(val) in (32, 36):
                try:
                    return uuid.UUID(val)
                except ValueError:
                    return val
        return val

    if hint == "bytes":
        if isinstance(val, (bytes, bytearray)):
            return val
        if isinstance(val, list):
            return bytes(val)
        if isinstance(val, str):
            return val.encode("latin1")
        return val

    if hint == "float":
        if isinstance(val, (int, float, str, bytes, bytearray)):
            try:
                return float(val)
            except (ValueError, TypeError):
                return val
        return val

    if hint == "int":
        if isinstance(val, (int, float, str, bytes, bytearray)):
            try:
                return int(val)
            except (ValueError, TypeError):
                return val
        return val

    if hint == "number":
        if isinstance(val, str):
            try:
                f = float(val)
                if f.is_integer() and not ("." in val or "e" in val.lower() or val.lower() in ("nan", "inf", "-inf", "infinity", "-infinity")):
                    return int(f)
                return f
            except ValueError:
                return val
        return val

    if hint == "default" or not isinstance(hint, dict):
        return val

    kind = hint.get("kind")

    if kind == "array" and isinstance(val, list):
        elem_hint = hint.get("element", "default")
        return [transform_arg(item, elem_hint) for item in val]

    if kind == "set" and isinstance(val, (list, set, frozenset)):
        elem_hint = hint.get("element", "default")
        items = [transform_arg(item, elem_hint) for item in val]
        return frozenset(items) if hint.get("frozenset") else set(items)

    if kind == "tuple" and (isinstance(val, tuple) or isinstance(val, list)):
        elem_hints = hint.get("elements", [])
        transformed = [
            transform_arg(item, elem_hints[i]) if i < len(elem_hints) else item
            for i, item in enumerate(val)
        ]
        return tuple(transformed)

    if kind == "dictionary" and isinstance(val, dict):
        key_hint = hint.get("key", "default")
        val_hint = hint.get("value", "default")
        return {
            transform_arg(k, key_hint): transform_arg(v, val_hint)
            for k, v in val.items()
        }

    if kind == "object" and isinstance(val, dict):
        field_hints = hint.get("fields", {})
        return {
            k: transform_arg(v, field_hints[k]) if k in field_hints else v
            for k, v in val.items()
        }

    if kind == "union":
        arms = hint.get("arms", [])
        if isinstance(val, str) and any(
            arm == "uuid" or (isinstance(arm, dict)
                              and arm.get("kind") == "uuid")
            for arm in arms
        ):
            try:
                return uuid.UUID(val)
            except ValueError:
                pass
        for arm in arms:
            transformed = transform_arg(val, arm)
            if isinstance(transformed, (uuid.UUID, bytes, bytearray)) or transformed != val:
                return transformed
        return val

    return val


def sanitize_output(obj: Any) -> Any:
    """Sanitizes PUT output values for msgpack serialization, converting complex or circular types."""
    if isinstance(obj, (bytes, bytearray)):
        return list(obj)
    if isinstance(obj, (set, frozenset, tuple, list)):
        return [sanitize_output(x) for x in obj]
    if isinstance(obj, uuid.UUID):
        return str(obj)
    if isinstance(obj, dict):
        res = {}
        for k, v in obj.items():
            s_k = sanitize_output(k)
            if isinstance(s_k, list):
                s_k = str(s_k)
            elif not isinstance(s_k, (str, int, float, bool)) and s_k is not None:
                s_k = str(s_k)
            res[s_k] = sanitize_output(v)
        return res
    return obj


def default_serializer(obj: Any) -> Any:
    """Custom serializer for msgpack handling bytes, sets, and UUIDs."""
    if isinstance(obj, (bytes, bytearray)):
        return list(obj)
    if isinstance(obj, (set, frozenset)):
        return list(obj)
    if isinstance(obj, uuid.UUID):
        return str(obj)
    raise TypeError(
        f"Object of type {type(obj).__name__} is not serializable")


# =====================================================================
# PUT Execution & Runner Loop
# =====================================================================

def run_put(input: RunnerInput, filename: str, fnname: str, fn: Any, cov: coverage.Coverage, covInfo: dict[str, dict[str, List]], pgm_files: List[str]) -> RunnerResult:
    global _tracer_running

    collect_options = input.get("collect")
    if collect_options is None:
        coverage_enabled = True
        debug_enabled = False
    else:
        coverage_enabled = bool(collect_options.get("coverageData"))
        debug_enabled = bool(collect_options.get("debugData"))

    if debug_enabled:
        if not logging.getLogger().handlers:
            logging.basicConfig(
                filename='nanofuzz_python_debug.log', level=logging.DEBUG)
        else:
            logging.getLogger().setLevel(logging.DEBUG)
        logging.debug(f"[{pid}] Running function '{fnname}' for {input}")
    else:
        logging.getLogger().setLevel(logging.CRITICAL + 1)

    timeout_ms = input.get("timeout", 0)

    # Propagate dynamic environment variables (e.g. NANOFUZZ_PROVENANCE)
    extra_env = input.get("env")
    if extra_env and isinstance(extra_env, dict):
        os.environ.update(extra_env)

    error = None
    error_name = "PythonPutError"
    skip = None
    is_timeout = False
    value = None

    args = list(input["args"])
    type_hints = input.get("typeHints", [])
    try:
        for i in range(len(args)):
            hint = type_hints[i] if i < len(type_hints) else None
            args[i] = transform_arg(args[i], hint, i)
    except Exception as e:
        error = e
        error_name = "ArgumentError"

    start_host_exec = time.perf_counter()
    run_time = 0.0
    repetitions = int(input.get("repetitions", 1))
    results: List[RunnerResultItem] = []
    req_validators = input.get("validators", [])

    for _ in range(repetitions):
        if coverage_enabled:
            reset_sys_monitoring_hits()

        r_error = None
        r_error_name = "PythonPutError"
        r_skip = None
        r_timeout = False
        r_val = None

        if error is not None:
            r_error = error
            r_error_name = error_name
        else:
            try:
                with redirect_stdout(io.StringIO()) as f:
                    with isolate_put_environment():
                        target_callable = fn.hypothesis.inner_test if (
                            hasattr(fn, 'hypothesis') and hasattr(fn.hypothesis, 'inner_test')) else fn
                        single_val = call_with_timeout(
                            target_callable, args, timeout_ms)
                        r_val = sanitize_output(
                            single_val) if single_val is not None else None
            except PutTimeoutException:
                r_timeout = True
            except Exception as e:
                if e.__class__.__name__ == "UnsatisfiedAssumption":
                    r_skip = e
                else:
                    r_error = e
                    r_error_name = e.__class__.__name__

        validator_results = {}
        if r_skip is None and req_validators:
            fuzz_result_dict = {
                "in": list(input["args"]),
                "out": r_val if not r_timeout and r_error is None else None,
                "exception": r_error is not None,
                "timeout": r_timeout,
            }
            if r_error is not None:
                cause_obj = None
                raw_cause = getattr(r_error, "__cause__", None) or getattr(
                    r_error, "__context__", None)
                if raw_cause is not None:
                    cause_obj = {
                        "name": raw_cause.__class__.__name__,
                        "message": str(raw_cause),
                        "stack": "".join(traceback.format_exception(raw_cause)),
                    }
                fuzz_result_dict["exception_details"] = {
                    "name": r_error.__class__.__name__,
                    "message": str(r_error),
                    "stack": "".join(traceback.format_exception(r_error)),
                    "cause": cause_obj,
                }

            mod_name = getattr(fn, "__module__", None)
            mod = sys.modules.get(mod_name) if mod_name else None

            for v_name in req_validators:
                v_fn = getattr(mod, v_name, None) if mod is not None else None
                if v_fn is None:
                    fallback_mod_name = mod_name or os.path.splitext(
                        os.path.basename(filename))[0]
                    [load_err, loaded_fn] = loadPythonFn(
                        filename, fallback_mod_name, v_name)
                    if load_err is not None:
                        validator_results[v_name] = {
                            "tag": "error",
                            "name": "ValidatorNotFoundError",
                            "message": f"Could not load validator function '{v_name}' in {filename}",
                        }
                        continue
                    v_fn = loaded_fn

                v_error = None
                v_skip = None
                v_timeout = False
                v_value = None

                try:
                    with redirect_stdout(io.StringIO()) as f:
                        with isolate_put_environment():
                            target_v_callable = v_fn.hypothesis.inner_test if (hasattr(
                                v_fn, 'hypothesis') and hasattr(v_fn.hypothesis, 'inner_test')) else v_fn
                            v_value = call_with_timeout(
                                target_v_callable, [fuzz_result_dict], timeout_ms)
                except PutTimeoutException:
                    v_timeout = True
                except Exception as e:
                    if e.__class__.__name__ == "UnsatisfiedAssumption":
                        v_skip = e
                    else:
                        v_error = e

                if v_timeout:
                    validator_results[v_name] = {"tag": "timeout"}
                elif v_skip is not None:
                    validator_results[v_name] = {
                        "tag": "skip", "message": str(v_skip)}
                elif v_error is not None:
                    if v_error.__class__.__name__ == "AssertionError":
                        msg = str(v_error) if str(
                            v_error) else "assertion failed"
                        validator_results[v_name] = {
                            "tag": "value",
                            "value": ["fail", msg],
                        }
                    else:
                        validator_results[v_name] = {
                            "tag": "error",
                            "name": v_error.__class__.__name__,
                            "message": str(v_error),
                            "stack": "".join(traceback.format_exception(v_error)),
                        }
                else:
                    validator_results[v_name] = {
                        "tag": "value",
                        "value": sanitize_output(v_value),
                    }

        r_cov_map = take_sys_monitoring_coverage() if coverage_enabled else None

        val_dict = validator_results if validator_results else {}

        if r_timeout:
            item_res: RunnerResultItem = {
                "tag": "timeout",
                "validators": val_dict,
            }
            if coverage_enabled and r_cov_map:
                item_res["coverageData"] = r_cov_map
            results.append(item_res)
        elif r_skip is not None:
            item_res: RunnerResultItem = {
                "tag": "skip",
                "message": str(r_skip),
                "validators": val_dict,
            }
            if coverage_enabled and r_cov_map:
                item_res["coverageData"] = r_cov_map
            results.append(item_res)
        elif r_error is not None:
            item_res: RunnerResultItem = {
                "tag": "error",
                "name": r_error_name,
                "message": str(r_error),
                "source": "put",
                "stack": "".join(traceback.format_exception(r_error)),
                "validators": val_dict,
            }
            if coverage_enabled and r_cov_map:
                item_res["coverageData"] = r_cov_map
            results.append(item_res)
        else:
            item_res: RunnerResultItem = {
                "tag": "value",
                "value": r_val,
                "validators": val_dict,
            }
            if coverage_enabled and r_cov_map:
                item_res["coverageData"] = r_cov_map
            results.append(item_res)

            run_time = (time.perf_counter() - start_host_exec) * 1000.0
    return {
        "results": results,
        "seq": input["seq"],
        "runTime": run_time,
    }


def put_result(result: RunnerResult) -> None:
    """Serializes and sends a RunnerResult execution response to stdout."""
    logging.debug(f"[{pid}] Returning result")
    send_msg(result)
    logging.debug(f"[{pid}]  - Result returned")


def send_msg(data: Any) -> None:
    """Packs and writes a message to stdout formatted as a 4-byte big-endian length prefix
    followed by the msgpack payload.
    """
    try:
        msg = cast(bytes, msgpack.packb(
            data, default=default_serializer, use_bin_type=True))
    except Exception as e:
        seq = -1
        run_time = None
        if isinstance(data, dict):
            seq = data.get("seq", -1)
            run_time = data.get("runTime")
        err_item = {
            "tag": "error",
            "name": type(e).__name__,
            "message": f"Serialization failure: {str(e)}",
            "source": "host",
            "stack": traceback.format_exc(),
            "validators": {},
        }
        err_res = {
            "results": [err_item],
            "seq": seq,
            "runTime": run_time,
        }
        try:
            msg = cast(bytes, msgpack.packb(
                err_res, default=default_serializer, use_bin_type=True))
        except Exception:
            msg = cast(bytes, msgpack.packb({
                "results": [{
                    "tag": "error",
                    "name": "SerializationError",
                    "message": "Critical serialization failure",
                    "source": "host",
                    "validators": {},
                }],
                "seq": seq,
                "runTime": run_time,
            }, default=default_serializer, use_bin_type=True))
    logging.debug(f"[{pid}]  - Writing {len(msg)} bytes")
    real_stdout.write(struct.pack('>I', len(msg)))  # payload size
    real_stdout.write(msg)  # payload
    real_stdout.flush()


if __name__ == "__main__":
    if len(sys.argv) < 4:
        print(
            "Usage: python PythonRunnerHost.py <filename.py> <module_name> <function_name> [coverage_scope] [direct_packages] [collect_static] [source_root]")
        sys.exit(2)

    # Arguments for loading the function
    filename = sys.argv[1]
    modulename = sys.argv[2]
    fnname = sys.argv[3]

    # Normalize the path: coverage.py keys its data by the resolved filename,
    # and `include` patterns must match it.
    filename = os.path.realpath(filename)

    # Change cwd from the extension to that of the Python script
    os.chdir(os.path.dirname(filename))

    try:
        coverage_scope = sys.argv[4] if len(sys.argv) > 4 else "project"
        if coverage_scope not in VALID_COVERAGE_SCOPES:
            raise ValueError(
                f"Invalid coverage_scope '{coverage_scope}'. Allowed values: {VALID_COVERAGE_SCOPES}"
            )
        direct_packages_raw = sys.argv[5] if len(sys.argv) > 5 else "[]"
        try:
            direct_packages = json.loads(direct_packages_raw)
        except Exception:
            direct_packages = []

        collect_static_arg = sys.argv[6] if len(sys.argv) > 6 else ""
        if len(sys.argv) > 7:
            source_root = sys.argv[7]
        elif not is_module_of_package(filename, modulename):
            source_root = os.path.dirname(filename)
        else:
            raise ValueError(
                f"Missing source_root for '{modulename}', a module of a package"
            )
        is_respawn = collect_static_arg.lower() == "respawn"
        collect_static = (
            collect_static_arg.lower() == "true"
            if len(sys.argv) > 6 and not is_respawn
            else ("static" in coverage_scope and not is_respawn)
        )

        pgm_files = program_files(
            filename, coverage_scope, direct_packages, source_root)

        # One in-memory coverage instance for the whole run.
        cov = coverage.Coverage(include=pgm_files, branch=True, data_file=None)

        # The PUT's (Program Under Test) source root goes first on sys.path
        # (see PythonModule.ts)
        if sys.path[0] != source_root:
            sys.path.insert(0, source_root)

        init_cov: Optional[coverage.Coverage] = None
        if is_respawn:
            # Respawn: do NOT run init_cov tracer, and skip static_coverage_all AST analysis
            logging.debug(
                f"[{pid}] Loading function '{fnname}' in {filename} (respawn)")
            [loadError, fn] = loadPythonFn(filename, modulename, fnname)
        elif collect_static:
            # Start temporary coverage tracer before loading module so static coverage is captured.
            init_cov = coverage.Coverage(branch=True, data_file=None)
            init_cov.start()

            # Try to load the function: either results in a RunnerErrorResult
            # or a callable function
            logging.debug(f"[{pid}] Loading function '{fnname}' in {filename}")
            [loadError, fn] = loadPythonFn(filename, modulename, fnname)
            init_cov.stop()
        else:
            # Load function without enabling coverage tracer at startup
            logging.debug(f"[{pid}] Loading function '{fnname}' in {filename}")
            [loadError, fn] = loadPythonFn(filename, modulename, fnname)

        if loadError is not None:
            logging.debug(f"[{pid}]  - Unable to load: {loadError}")
            _startup_hb.stop()
            send_msg(loadError)
            try:
                sys.stdin.buffer.read()
            except Exception:
                pass
            sys.exit(0)

        logging.debug(f"[{pid}]  - Loaded function")

        if is_respawn:
            covInfo = {}
            initialCoverage = {}
        elif collect_static:
            assert init_cov is not None
            pgm_files = program_files(
                filename, coverage_scope, direct_packages, source_root)
            cov = coverage.Coverage(
                include=pgm_files, branch=True, data_file=None)

            # Static analysis of the program: the executable lines, functions, and
            # branches of every file it is made of.
            covInfo = static_coverage_all(cov, pgm_files)

            # Initial coverage structure sent at startup includes top-level lines executed at module load
            initialCoverage = {}
            for file in pgm_files:
                info = dict(covInfo[file])
                lines = coverage_lines(init_cov, file)
                arcs = coverage_arcs(init_cov, file)
                if lines:
                    info["lines"] = lines
                if arcs:
                    info["arcs"] = arcs
                initialCoverage[file] = info
        else:
            # Re-query program_files now that imports are loaded
            pgm_files = program_files(
                filename, coverage_scope, direct_packages, source_root)
            cov = coverage.Coverage(
                include=pgm_files, branch=True, data_file=None)

            covInfo = static_coverage_all(cov, pgm_files)
            initialCoverage = {file: dict(covInfo[file]) for file in pgm_files}

        logging.debug(
            f"[{pid}] Analyzed {len(covInfo)} file(s) of the program under test")

        init_file_to_idx(pgm_files)

        # Build FileCoverageSchema for each monitored file
        schemas = {f: FileCoverageSchema(
            f, covInfo.get(f, {})) for f in pgm_files}
        init_sys_monitoring(schemas)
        reset_sys_monitoring_hits()
        coverage_file_map = build_coverage_file_map(schemas)

        # If collect_static is enabled, stamp initial module-load line hits into coverage_file_map
        if collect_static:
            for file in pgm_files:
                file_cov = coverage_file_map.get(file)
                s = schemas.get(file)
                if file_cov and s:
                    lines = initialCoverage.get(file, {}).get("lines", [])
                    for line in lines:
                        sidx = s.line_to_sidx.get(line)
                        if sidx is not None:
                            file_cov["s"][sidx] = 1
    except Exception as e:
        _startup_hb.stop()
        err_res: RunnerErrorResult = {
            "tag": "error",
            "name": "PythonRunnerHostError",
            "message": str(e),
            "source": "host",
            "stack": traceback.format_exc(),
            "seq": -1
        }
        send_msg(err_res)
        try:
            sys.stdin.buffer.read()
        except Exception:
            pass
        sys.exit(0)
    finally:
        _startup_hb.stop()

    # Ready for inputs
    send_msg("READY")
    logging.debug(f"[{pid}] Sent READY message")

    # Send the initial coverage info once
    send_msg(coverage_file_map)
    logging.debug(
        f"[{pid}] Sent initialCoverage for {len(coverage_file_map)} file(s)")

    # Start the run loop
    while True:
        logging.debug(f"[{pid}] Top of main loop")
        put_result(run_put(get_inputs(), filename, fnname, fn,
                   cov, covInfo, pgm_files))  # Call the put
