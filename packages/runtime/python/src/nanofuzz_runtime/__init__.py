from typing import Any, Literal, List, NotRequired, Optional, TypedDict, Union


class ExceptionCause(TypedDict):
    name: str
    message: str
    stack: NotRequired[Optional[str]]
    is_panic: NotRequired[Optional[Literal[True]]]


class ExceptionDetails(TypedDict):
    name: str
    message: str
    stack: NotRequired[Optional[str]]
    is_panic: NotRequired[Optional[Literal[True]]]
    cause: NotRequired[Optional[ExceptionCause]]


_FuzzTestResultSuccess = TypedDict(
    '_FuzzTestResultSuccess',
    {
        'in': List[Any],
        'out': Any,
        'exception': Literal[False],
        'timeout': bool,
    },
)


_FuzzTestResultException = TypedDict(
    '_FuzzTestResultException',
    {
        'in': List[Any],
        'out': Any,
        'exception': Literal[True],
        'timeout': bool,
        'exception_details': ExceptionDetails,
    },
)


FuzzTestResult = Union[_FuzzTestResultSuccess, _FuzzTestResultException]


class UnsatisfiedAssumption(Exception):
    """Exception raised when a test input assumption is not satisfied."""
    pass


def assume(condition: Any, message: Optional[str] = None) -> Literal[True]:
    """
    Evaluates condition for truthiness. If condition is truthy, returns True.
    If condition is falsy, raises UnsatisfiedAssumption to skip the test input.

    Optional message parameter provides an explanation for why the condition failed.
    """
    if not condition:
        raise UnsatisfiedAssumption(message or "Unsatisfied assumption")
    return True


def put(*targets: Any) -> Any:
    """
    Decorator specifying the Program Under Test (PUT) target(s) for a harness function.
    """
    def decorator(fn: Any) -> Any:
        return fn
    return decorator


__all__ = [
    "ExceptionCause",
    "ExceptionDetails",
    "FuzzTestResult",
    "UnsatisfiedAssumption",
    "assume",
    "put",
]
