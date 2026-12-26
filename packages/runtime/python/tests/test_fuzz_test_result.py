from nanofuzz_runtime import FuzzTestResult, ExceptionDetails


def test_fuzz_test_result_success():
    res: FuzzTestResult = {
        "in": [1, 2],
        "out": 3,
        "exception": False,
        "timeout": False,
    }
    assert res["exception"] is False
    assert res["out"] == 3


def test_fuzz_test_result_exception():
    details: ExceptionDetails = {
        "name": "ValueError",
        "message": "invalid input",
        "stack": "Traceback ...",
        "is_panic": True,
        "cause": {
            "name": "UnderlyingError",
            "message": "root cause",
        },
    }
    res: FuzzTestResult = {
        "in": [-1],
        "out": None,
        "exception": True,
        "timeout": False,
        "exception_details": details,
    }
    assert res["exception"] is True
    assert res["exception_details"]["name"] == "ValueError"
    assert res["exception_details"].get("is_panic") is True
    cause = res["exception_details"].get("cause")
    assert cause is not None
    assert cause["name"] == "UnderlyingError"
