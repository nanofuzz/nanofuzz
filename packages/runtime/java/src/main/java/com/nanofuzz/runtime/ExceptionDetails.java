package com.nanofuzz.runtime;

import java.util.Objects;

/**
 * Structured details for an uncaught exception.
 */
public class ExceptionDetails {

  private final String name;
  private final String message;
  private final String stack;
  private final ExceptionDetails cause;

  /**
   * Constructs an ExceptionDetails instance with optional single-depth cause.
   *
   * @param name    Exception class name
   * @param message Exception message
   * @param stack   Serialized stack trace
   * @param cause   Underlying root cause (recursive cause omitted)
   */
  public ExceptionDetails(String name, String message, String stack, ExceptionDetails cause) {
    this.name = name != null ? name : "Exception";
    this.message = message != null ? message : "";
    this.stack = stack;
    this.cause = cause != null && cause.getCause() != null
        ? new ExceptionDetails(cause.getName(), cause.getMessage(), cause.getStack(), null)
        : cause;
  }

  public ExceptionDetails(String name, String message, String stack) {
    this(name, message, stack, null);
  }

  public ExceptionDetails(String name, String message) {
    this(name, message, null, null);
  }

  public String getName() {
    return name;
  }

  public String getMessage() {
    return message;
  }

  public String getStack() {
    return stack;
  }

  public ExceptionDetails getCause() {
    return cause;
  }

  @Override
  public boolean equals(Object o) {
    if (this == o)
      return true;
    if (!(o instanceof ExceptionDetails that))
      return false;
    return Objects.equals(name, that.name)
        && Objects.equals(message, that.message)
        && Objects.equals(stack, that.stack)
        && Objects.equals(cause, that.cause);
  }

  @Override
  public int hashCode() {
    return Objects.hash(name, message, stack, cause);
  }

  @Override
  public String toString() {
    return "ExceptionDetails{name='" + name + "', message='" + message + "'}";
  }
}
