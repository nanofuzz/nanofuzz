package com.nanofuzz.runtime.runner;

import com.nanofuzz.runtime.FuzzTestResult;
import com.nanofuzz.runtime.UnsatisfiedAssumptionException;
import com.nanofuzz.runtime.ValidatorResult;
import org.jacoco.core.analysis.Analyzer;
import org.jacoco.core.analysis.CoverageBuilder;
import org.jacoco.core.analysis.IClassCoverage;
import org.jacoco.core.analysis.ICounter;
import org.jacoco.core.analysis.ILine;
import org.jacoco.core.analysis.IMethodCoverage;
import org.jacoco.core.data.ExecutionDataStore;
import org.jacoco.core.data.SessionInfoStore;
import org.jacoco.core.instr.Instrumenter;
import org.jacoco.core.runtime.IRuntime;
import org.jacoco.core.runtime.LoggerRuntime;
import org.jacoco.core.runtime.RuntimeData;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.msgpack.jackson.dataformat.MessagePackFactory;

import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.PrintStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.lang.reflect.Array;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.lang.reflect.ParameterizedType;
import java.lang.reflect.RecordComponent;
import java.lang.reflect.Type;
import java.lang.reflect.WildcardType;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.URL;
import java.net.URLClassLoader;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.LinkedList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.PriorityQueue;
import java.util.Queue;
import java.util.Set;
import java.util.SortedMap;
import java.util.SortedSet;
import java.util.Stack;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.UUID;
import java.util.Vector;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Persistent JVM host daemon for executing Java target functions and property
 * validators under NaNofuzz supervision.
 *
 * Communicates with NaNofuzz TypeScript runner over stdio using 4-byte
 * big-endian
 * length-prefixed JSON frames.
 */
public class JavaRunnerHost {

  private static final byte[] HEARTBEAT_BYTES = new byte[] {
      0, 0, 0, 6, (byte) 0xa5, 'H', 'E', 'A', 'R', 'T'
  };
  private static final ObjectMapper MAPPER = new ObjectMapper(new MessagePackFactory());

  private static final String PlaceHolderValueKey = "____JSONN____61581952310____VALUE____";
  private static final String PlaceHolderBigIntKey = "____JSONN____61581952310____BIGINT____";
  private static final String PlaceHolderUint8ArrayKey = "____JSONN____61581952310____UINT8ARRAY____";
  private static final String PlaceHolderMapKey = "____JSONN____61581952310____MAP____";
  private static final String PlaceHolderSetKey = "____JSONN____61581952310____SET____";
  private static final String UndefinedValue = "__undefined__";

  private final String defaultClassName;
  private final String defaultMethodName;
  private final String classesDir;
  private final DataOutputStream protocolOut;
  private InstrumentingClassLoader classLoader;
  private long lastClassLoaderMtime = 0;
  private ExecutorService executor;
  private RuntimeData runtimeData;
  private Instrumenter instrumenter;
  private final Map<String, byte[]> originalBytecode = new java.util.concurrent.ConcurrentHashMap<>();

  /**
   * Constructs a new JavaRunnerHost daemon instance.
   *
   * @param defaultClassName  Default target class name
   * @param defaultMethodName Default target method name
   * @param classesDir        Directory containing compiled target .class files
   * @param protocolOut       Stream for protocol communication back to TypeScript
   *                          parent
   */
  public JavaRunnerHost(
      String defaultClassName,
      String defaultMethodName,
      String classesDir,
      OutputStream protocolOut) {
    this.defaultClassName = defaultClassName;
    this.defaultMethodName = defaultMethodName;
    this.classesDir = classesDir;
    this.protocolOut = new DataOutputStream(protocolOut);
    this.executor = createExecutor();
    initClassLoader();
  } // fn: JavaRunnerHost

  /**
   * Creates a daemon single-thread executor for executing target calls with
   * timeout control.
   *
   * @return Configured ExecutorService
   */
  private static ExecutorService createExecutor() {
    return Executors.newSingleThreadExecutor(r -> {
      Thread t = new Thread(r, "nanofuzz-runner-worker");
      t.setDaemon(true);
      return t;
    });
  } // fn: createExecutor

  /**
   * Initializes the InstrumentingClassLoader pointing to the compiled target
   * classes directory.
   */
  private void initClassLoader() {
    try {
      if (runtimeData == null) {
        runtimeData = new RuntimeData();
        IRuntime runtime = new LoggerRuntime();
        runtime.startup(runtimeData);
        instrumenter = new Instrumenter(runtime);
      }
      originalBytecode.clear();
      List<URL> urls = new ArrayList<>();
      if (classesDir != null && !classesDir.isEmpty()) {
        String[] entries = classesDir.split(java.util.regex.Pattern.quote(File.pathSeparator));
        for (String entry : entries) {
          if (!entry.isEmpty()) {
            File f = new File(entry);
            if (f.exists()) {
              urls.add(f.toURI().toURL());
              if (f.lastModified() > lastClassLoaderMtime) {
                lastClassLoaderMtime = f.lastModified();
              }
            }
          }
        }
      }
      this.classLoader = new InstrumentingClassLoader(
          urls.toArray(new URL[0]),
          getClass().getClassLoader(),
          instrumenter,
          originalBytecode);
    } catch (Exception e) {
      this.classLoader = new InstrumentingClassLoader(
          new URL[0],
          getClass().getClassLoader(),
          null,
          originalBytecode);
    }
  } // fn: initClassLoader

  /**
   * Checks if the classes directory has been modified since classloader creation
   * and re-creates the classloader to reload fresh class bytecodes if needed.
   */
  private void refreshClassLoaderIfNeeded() {
    if (classesDir != null && !classesDir.isEmpty()) {
      String[] entries = classesDir.split(java.util.regex.Pattern.quote(File.pathSeparator));
      for (String entry : entries) {
        if (!entry.isEmpty()) {
          File f = new File(entry);
          if (f.exists() && f.lastModified() > lastClassLoaderMtime) {
            initClassLoader();
            break;
          }
        }
      }
    }
  } // fn: refreshClassLoaderIfNeeded

  /**
   * Main daemon request-response event loop over stdio.
   * Reads 4-byte big-endian length-prefixed JSON frames, processes the request,
   * and writes length-prefixed responses.
   *
   * @throws IOException On pipe or stream failure
   */
  public void runLoop() throws IOException {
    // Send immediate heartbeat on startup
    protocolOut.write(HEARTBEAT_BYTES);
    protocolOut.flush();

    try {
      validateTarget();
    } catch (Throwable t) {
      sendErrorAndPark(protocolOut, t);
      return;
    }

    byte[] readyBytes = MAPPER.writeValueAsBytes("READY");
    synchronized (protocolOut) {
      protocolOut.writeInt(readyBytes.length);
      protocolOut.write(readyBytes);
      protocolOut.flush();
    }

    DataInputStream in = new DataInputStream(System.in);

    while (true) {
      int length;
      try {
        length = in.readInt();
      } catch (Exception e) {
        // EOF or pipe broken
        break;
      }

      byte[] payloadBytes = new byte[length];
      in.readFully(payloadBytes);

      @SuppressWarnings("unchecked")
      Map<String, Object> req = (Map<String, Object>) MAPPER.readValue(payloadBytes, Map.class);
      if (req == null) {
        continue;
      }

      Map<String, Object> resp = handleRequest(req);
      byte[] respBytes;
      try {
        respBytes = MAPPER.writeValueAsBytes(resp);
      } catch (Exception e) {
        Map<String, Object> errResp = new LinkedHashMap<>();
        errResp.put("tag", "error");
        errResp.put("name", e.getClass().getSimpleName());
        errResp.put("message", "Serialization failure: " + e.getMessage());
        errResp.put("source", "host");
        errResp.put("seq", req.get("seq"));
        try {
          respBytes = MAPPER.writeValueAsBytes(errResp);
        } catch (Exception fatal) {
          respBytes = new byte[0];
        }
      }

      synchronized (protocolOut) {
        protocolOut.writeInt(respBytes.length);
        protocolOut.write(respBytes);
        protocolOut.flush();
      }
    }

    executor.shutdownNow();
  } // fn: runLoop

  /**
   * Processes a single fuzzer execution request.
   * Dispatches the target method call under timeout supervision, evaluates
   * companion validators, and builds the structured result dictionary.
   *
   * @param req Request dictionary
   * @return Structured response dictionary
   */
  @SuppressWarnings("unchecked")
  private Map<String, Object> handleRequest(Map<String, Object> req) {
    long seq = req.get("seq") instanceof Number n ? n.longValue() : 0;
    List<Object> rawArgs = req.get("args") instanceof List<?> list ? (List<Object>) list : Collections.emptyList();
    List<Object> args = (List<Object>) unwrapJsonn(rawArgs);
    long timeout = req.get("timeout") instanceof Number n ? n.longValue() : 0;
    List<String> validators = req.get("validators") instanceof List<?> list ? (List<String>) list
        : Collections.emptyList();

    String className = defaultClassName;
    String methodName = defaultMethodName;

    refreshClassLoaderIfNeeded();

    Map<String, Object> response = new LinkedHashMap<>();
    response.put("seq", seq);

    Class<?> targetClass;
    try {
      targetClass = classLoader.loadClass(className);
    } catch (ClassNotFoundException e) {
      response.put("tag", "error");
      response.put("name", "ClassNotFoundException");
      response.put("message", "Target class not found: " + className);
      response.put("source", "host");
      return response;
    }

    Method targetMethod = findMethod(targetClass, methodName, args.size());
    if (targetMethod == null) {
      response.put("tag", "error");
      response.put("name", "NoSuchMethodException");
      response.put("message", "Method " + methodName + " with " + args.size() + " args not found in " + className);
      response.put("source", "host");
      return response;
    }

    targetMethod.setAccessible(true);
    Object targetInstance = null;
    if (!Modifier.isStatic(targetMethod.getModifiers())) {
      try {
        Constructor<?> ctor = targetClass.getDeclaredConstructor();
        ctor.setAccessible(true);
        targetInstance = ctor.newInstance();
      } catch (Exception e) {
        response.put("tag", "error");
        response.put("name", e.getClass().getSimpleName());
        response.put("message", "Failed to instantiate class: " + e.getMessage());
        response.put("source", "host");
        return response;
      }
    }

    Object[] convertedArgs;
    try {
      convertedArgs = convertArgs(args, targetMethod.getGenericParameterTypes());
    } catch (Exception e) {
      response.put("tag", "error");
      response.put("name", "IllegalArgumentException");
      response.put("message", "Argument conversion failed: " + e.getMessage());
      response.put("source", "host");
      return response;
    }

    final Object finalInstance = targetInstance;
    final Method finalMethod = targetMethod;
    final Object[] finalArgs = convertedArgs;

    // Batch generator invocations to reduce IPC bridge roundtrips
    int repetitions = 1;
    if (req.containsKey("repetitions") && req.get("repetitions") instanceof Number num) {
      repetitions = Math.max(1, num.intValue());
    }
    final int finalReps = repetitions;

    if (runtimeData != null) {
      runtimeData.reset();
    }

    List<Map<String, Object>> results = new ArrayList<>();

    if (finalReps > 1) {
      for (int i = 0; i < finalReps; i++) {
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("validators", Collections.emptyMap());
        try {
          Callable<Object> singleTask = () -> wrapJsonn(finalMethod.invoke(finalInstance, finalArgs));
          Future<Object> singleFut = executor.submit(singleTask);
          Object val = timeout > 0 ? singleFut.get(timeout, TimeUnit.MILLISECONDS) : singleFut.get();
          item.put("tag", "value");
          item.put("value", val);
          results.add(item);
        } catch (TimeoutException te) {
          item.put("tag", "timeout");
          results.add(item);
        } catch (Throwable t) {
          Throwable cause = t instanceof ExecutionException ee && ee.getCause() != null ? ee.getCause() : t;
          if (cause instanceof InvocationTargetException ite && ite.getCause() != null) {
            cause = ite.getCause();
          }
          if (cause instanceof UnsatisfiedAssumptionException uae) {
            item.put("tag", "skip");
            item.put("message", uae.getMessage() != null ? uae.getMessage() : "Unsatisfied assumption");
          } else {
            item.put("tag", "error");
            item.put("name", cause.getClass().getSimpleName());
            item.put("message", cause.getMessage() != null ? cause.getMessage() : cause.toString());
            item.put("stack", getStackTrace(cause));
            item.put("source", "put");
          }
          results.add(item);
        }
      }
    } else {
      Map<String, Object> item = new LinkedHashMap<>();
      Object outputValue = null;
      Throwable caughtException = null;

      Future<Object> future = null;
      try {
        Callable<Object> task = () -> wrapJsonn(finalMethod.invoke(finalInstance, finalArgs));
        future = executor.submit(task);
        outputValue = timeout > 0 ? future.get(timeout, TimeUnit.MILLISECONDS) : future.get();
      } catch (TimeoutException te) {
        if (future != null) {
          future.cancel(true);
        }
        executor.shutdownNow();
        executor = createExecutor();
        item.put("tag", "timeout");
      } catch (Throwable t) {
        Throwable cause = t instanceof ExecutionException ee && ee.getCause() != null ? ee.getCause() : t;
        if (cause instanceof InvocationTargetException ite && ite.getCause() != null) {
          cause = ite.getCause();
        }
        caughtException = cause;
      }

      if (item.containsKey("tag") && "timeout".equals(item.get("tag"))) {
        // timeout already set
      } else if (caughtException instanceof UnsatisfiedAssumptionException uae) {
        item.put("tag", "skip");
        item.put("message", uae.getMessage() != null ? uae.getMessage() : "Unsatisfied assumption");
      } else if (caughtException != null) {
        item.put("tag", "error");
        item.put("name", caughtException.getClass().getSimpleName());
        item.put("message",
            caughtException.getMessage() != null ? caughtException.getMessage() : caughtException.toString());
        item.put("stack", getStackTrace(caughtException));
        item.put("source", "put");
        Throwable cause = caughtException.getCause();
        if (cause != null && cause != caughtException) {
          Map<String, Object> causeMap = new LinkedHashMap<>();
          causeMap.put("name", cause.getClass().getSimpleName());
          causeMap.put("message", cause.getMessage() != null ? cause.getMessage() : cause.toString());
          causeMap.put("stack", getStackTrace(cause));
          item.put("cause", causeMap);
        }
      } else {
        item.put("tag", "value");
        item.put("value", outputValue);
      }

      Map<String, Object> valMap = new LinkedHashMap<>();
      if (!validators.isEmpty() && !"skip".equals(item.get("tag"))) {
        boolean isException = caughtException != null;
        com.nanofuzz.runtime.ExceptionDetails details = null;
        if (isException) {
          com.nanofuzz.runtime.ExceptionDetails causeDetails = null;
          Throwable cause = caughtException.getCause();
          if (cause != null && cause != caughtException) {
            causeDetails = new com.nanofuzz.runtime.ExceptionDetails(
                cause.getClass().getName(),
                cause.getMessage() != null ? cause.getMessage() : cause.toString(),
                getStackTrace(cause));
          }
          details = new com.nanofuzz.runtime.ExceptionDetails(
              caughtException.getClass().getName(),
              caughtException.getMessage() != null ? caughtException.getMessage() : caughtException.toString(),
              getStackTrace(caughtException),
              causeDetails);
        }
        FuzzTestResult resultObj = new FuzzTestResult(args, outputValue, isException,
            "timeout".equals(item.get("tag")), details);
        for (String vName : validators) {
          valMap.put(vName, executeValidatorWithTimeout(targetClass, finalInstance, vName, resultObj, timeout));
        }
      }
      item.put("validators", valMap);
      results.add(item);
    }

    // Collect coverage data if requested
    boolean collectCoverage = req.get("coverage") == null || Boolean.TRUE.equals(req.get("coverage"));
    if (collectCoverage && runtimeData != null) {
      try {
        ExecutionDataStore execData = new ExecutionDataStore();
        SessionInfoStore sessionInfos = new SessionInfoStore();
        runtimeData.collect(execData, sessionInfos, false);

        CoverageBuilder builder = new CoverageBuilder();
        Analyzer analyzer = new Analyzer(execData, builder);
        for (Map.Entry<String, byte[]> entry : originalBytecode.entrySet()) {
          analyzer.analyzeClass(entry.getValue(), entry.getKey());
        }

        Map<String, Object> jacocoCoverage = new LinkedHashMap<>();
        for (IClassCoverage cc : builder.getClasses()) {
          Map<String, Object> classData = new LinkedHashMap<>();
          classData.put("name", cc.getName());
          classData.put("sourceFileName", cc.getSourceFileName());

          Map<String, Object> linesMap = new LinkedHashMap<>();
          for (int l = cc.getFirstLine(); l <= cc.getLastLine(); l++) {
            ILine line = cc.getLine(l);
            if (line.getStatus() != ICounter.EMPTY) {
              Map<String, Object> lineData = new LinkedHashMap<>();
              lineData.put("status", line.getStatus());
              lineData.put("coveredInstructions", line.getInstructionCounter().getCoveredCount());
              lineData.put("totalInstructions", line.getInstructionCounter().getTotalCount());
              lineData.put("coveredBranches", line.getBranchCounter().getCoveredCount());
              lineData.put("totalBranches", line.getBranchCounter().getTotalCount());
              linesMap.put(String.valueOf(l), lineData);
            }
          }
          classData.put("lines", linesMap);

          Map<String, Object> methodsMap = new LinkedHashMap<>();
          for (IMethodCoverage mc : cc.getMethods()) {
            Map<String, Object> methodData = new LinkedHashMap<>();
            methodData.put("name", mc.getName());
            methodData.put("desc", mc.getDesc());
            methodData.put("coveredInstructions", mc.getInstructionCounter().getCoveredCount());
            methodData.put("totalInstructions", mc.getInstructionCounter().getTotalCount());
            methodsMap.put(mc.getName(), methodData);
          }
          classData.put("methods", methodsMap);

          jacocoCoverage.put(cc.getName(), classData);
        }

        response.put("jacocoCoverage", jacocoCoverage);
        runtimeData.reset();
      } catch (Exception e) {
        System.err.println("Nanofuzz Coverage Collection Error: " + e.getMessage());
        e.printStackTrace(System.err);
        response.put("coverageError",
            e.getClass().getName() + ": " + (e.getMessage() != null ? e.getMessage() : e.toString()));
      }
    }

    response.put("results", results);
    return response;
  } // fn: handleRequest

  /**
   * Invokes a companion property validator method under timeout supervision.
   *
   * @param targetClass    The class containing the validator method
   * @param targetInstance Instance of the target class (if non-static)
   * @param validatorName  Name of the validator method
   * @param resultObj      The FuzzTestResult object to validate
   * @param timeout        Timeout in milliseconds (0 for no timeout)
   * @return Validator result dictionary ({tag: "value"|"error"|"skip"|"timeout",
   *         value/message})
   */
  private Map<String, Object> executeValidatorWithTimeout(
      Class<?> targetClass,
      Object targetInstance,
      String validatorName,
      FuzzTestResult resultObj,
      long timeout) {
    if (timeout <= 0) {
      return executeValidator(targetClass, targetInstance, validatorName, resultObj);
    }
    Future<Map<String, Object>> vFuture = executor.submit(
        () -> executeValidator(targetClass, targetInstance, validatorName, resultObj));
    try {
      return vFuture.get(timeout, TimeUnit.MILLISECONDS);
    } catch (TimeoutException te) {
      vFuture.cancel(true);
      // Recycle the executor pool to dispose of any uncooperative non-terminating
      // thread
      executor.shutdownNow();
      executor = createExecutor();
      Map<String, Object> vRes = new LinkedHashMap<>();
      vRes.put("tag", "timeout");
      return vRes;
    } catch (InterruptedException ie) {
      Thread.currentThread().interrupt();
      Map<String, Object> vRes = new LinkedHashMap<>();
      vRes.put("tag", "error");
      vRes.put("message", "Validator interrupted");
      return vRes;
    } catch (ExecutionException ee) {
      Throwable cause = ee.getCause() != null ? ee.getCause() : ee;
      Map<String, Object> vRes = new LinkedHashMap<>();
      vRes.put("tag", "error");
      vRes.put("message", cause.getMessage() != null ? cause.getMessage() : cause.toString());
      return vRes;
    }
  } // fn: executeValidatorWithTimeout

  /**
   * Invokes a companion property validator method with the execution result.
   *
   * @param targetClass    The class containing the validator method
   * @param targetInstance Instance of the target class (if non-static)
   * @param validatorName  Name of the validator method
   * @param resultObj      The FuzzTestResult object to validate
   * @return Validator result dictionary ({tag: "value"|"error"|"skip",
   *         value/message})
   */
  private Map<String, Object> executeValidator(
      Class<?> targetClass,
      Object targetInstance,
      String validatorName,
      FuzzTestResult resultObj) {
    Map<String, Object> vRes = new LinkedHashMap<>();
    Method vm = findValidatorMethod(targetClass, validatorName);
    if (vm == null) {
      vRes.put("tag", "error");
      vRes.put("message", "Validator method not found: " + validatorName);
      return vRes;
    }

    try {
      vm.setAccessible(true);
      Object inst = Modifier.isStatic(vm.getModifiers()) ? null : targetInstance;
      Object res = vm.invoke(inst, resultObj);
      if (res instanceof ValidatorResult vr) {
        vRes.put("tag", "value");
        vRes.put("value", vr.asStr());
      } else if (res instanceof Boolean b) {
        vRes.put("tag", "value");
        vRes.put("value", b ? "pass" : "fail");
      } else if (res instanceof String s) {
        vRes.put("tag", "value");
        vRes.put("value", s);
      } else if (res instanceof List<?> list && !list.isEmpty()) {
        vRes.put("tag", "value");
        vRes.put("value", list);
      } else if (res instanceof Object[] arr && arr.length > 0) {
        vRes.put("tag", "value");
        vRes.put("value", Arrays.asList(arr));
      } else {
        vRes.put("tag", "value");
        vRes.put("value", "unknown");
      }
    } catch (Throwable t) {
      Throwable cause = t instanceof InvocationTargetException ite && ite.getCause() != null ? ite.getCause() : t;
      if (cause instanceof UnsatisfiedAssumptionException uae) {
        vRes.put("tag", "skip");
        vRes.put("message", uae.getMessage() != null ? uae.getMessage() : "Unsatisfied assumption");
      } else if (cause instanceof AssertionError ae) {
        vRes.put("tag", "value");
        String msg = ae.getMessage() != null ? ae.getMessage() : "assertion failed";
        vRes.put("value", List.of("fail", msg));
      } else {
        vRes.put("tag", "error");
        vRes.put("message", cause.getMessage() != null ? cause.getMessage() : cause.toString());
      }
    }
    return vRes;
  } // fn: executeValidator

  /**
   * Collects all methods for a class, including public methods (from class and
   * all interfaces/superclasses) and declared methods walked up the class
   * hierarchy.
   *
   * @param clazz Class to inspect
   * @return List of all accessible and declared methods across hierarchy
   */
  private static List<Method> getAllMethods(Class<?> clazz) {
    List<Method> methods = new ArrayList<>();
    Collections.addAll(methods, clazz.getMethods());
    for (Class<?> curr = clazz; curr != null && curr != Object.class; curr = curr.getSuperclass()) {
      for (Method m : curr.getDeclaredMethods()) {
        if (!methods.contains(m)) {
          methods.add(m);
        }
      }
    }
    return methods;
  } // fn: getAllMethods

  /**
   * Locates a target method by name and parameter count across the class
   * hierarchy,
   * with support for overloaded method name suffixes (e.g.
   * {@code method_paramType}).
   *
   * @param clazz      Class to search
   * @param name       Method name or disambiguated name
   * @param paramCount Expected number of parameters
   * @return Matching Method or null if not found
   */
  private Method findMethod(Class<?> clazz, String name, int paramCount) {
    for (Method m : getAllMethods(clazz)) {
      if (m.getParameterCount() == paramCount && isMethodNameMatch(m.getName(), name)) {
        return m;
      }
    }
    return null;
  } // fn: findMethod

  /**
   * Checks whether a method name matches the given requested name, supporting
   * overloaded method suffixes formatted like {@code methodName_paramType}.
   */
  private static boolean isMethodNameMatch(String actualName, String requestedName) {
    if (actualName.equals(requestedName)) {
      return true;
    }
    return requestedName.startsWith(actualName + "_");
  } // fn: isMethodNameMatch

  /**
   * Locates a companion validator method by name taking exactly 1 parameter.
   *
   * @param clazz Class to search
   * @param name  Validator method name
   * @return Matching Method or null if not found
   */
  private Method findValidatorMethod(Class<?> clazz, String name) {
    for (Method m : getAllMethods(clazz)) {
      if (m.getName().equals(name) && m.getParameterCount() == 1) {
        return m;
      }
    }
    return null;
  } // fn: findValidatorMethod

  /**
   * Unwraps JSONN placeholder maps received over MessagePack IPC.
   *
   * @param val Raw object from MessagePack deserialization
   * @return Unwrapped Java object
   */
  private static Object unwrapJsonn(Object val) {
    if (val instanceof Map<?, ?> map) {
      if (UndefinedValue.equals(map.get(PlaceHolderValueKey))) {
        return null;
      }
      if (map.containsKey(PlaceHolderBigIntKey)) {
        return new BigInteger(String.valueOf(map.get(PlaceHolderBigIntKey)));
      }
      if (map.containsKey(PlaceHolderUint8ArrayKey)) {
        Object raw = map.get(PlaceHolderUint8ArrayKey);
        if (raw instanceof List<?> list) {
          byte[] bytes = new byte[list.size()];
          for (int i = 0; i < list.size(); i++) {
            bytes[i] = ((Number) list.get(i)).byteValue();
          }
          return bytes;
        }
        if (raw instanceof byte[] b) {
          return b;
        }
      }
      if (map.containsKey(PlaceHolderSetKey)) {
        Object raw = map.get(PlaceHolderSetKey);
        if (raw instanceof List<?> list) {
          Set<Object> set = new LinkedHashSet<>();
          for (Object item : list) {
            set.add(unwrapJsonn(item));
          }
          return set;
        }
      }
      if (map.containsKey(PlaceHolderMapKey)) {
        Object raw = map.get(PlaceHolderMapKey);
        if (raw instanceof List<?> list) {
          Map<Object, Object> m = new LinkedHashMap<>();
          for (Object entry : list) {
            if (entry instanceof List<?> pair && pair.size() == 2) {
              m.put(unwrapJsonn(pair.get(0)), unwrapJsonn(pair.get(1)));
            }
          }
          return m;
        }
      }
      Map<String, Object> unwrapped = new LinkedHashMap<>();
      for (Map.Entry<?, ?> e : map.entrySet()) {
        unwrapped.put(String.valueOf(e.getKey()), unwrapJsonn(e.getValue()));
      }
      return unwrapped;
    }
    if (val instanceof List<?> list) {
      List<Object> unwrapped = new ArrayList<>(list.size());
      for (Object item : list) {
        unwrapped.add(unwrapJsonn(item));
      }
      return unwrapped;
    }
    return val;
  } // fn: unwrapJsonn

  /**
   * Wraps Java objects into JSONN placeholder structures for MessagePack
   * serialization.
   *
   * @param val Java value produced by target
   * @return Object serializable to MessagePack with JSONN conventions
   */
  private static Object wrapJsonn(Object val) {
    if (val == null) {
      return null;
    }
    if (val instanceof BigInteger || val instanceof Long) {
      return Map.of(PlaceHolderBigIntKey, val.toString());
    }
    if (val instanceof byte[] bytes) {
      List<Integer> list = new ArrayList<>(bytes.length);
      for (byte b : bytes) {
        list.add(b & 0xff);
      }
      return Map.of(PlaceHolderUint8ArrayKey, list);
    }
    if (val instanceof Set<?> set) {
      List<Object> list = new ArrayList<>(set.size());
      for (Object item : set) {
        list.add(wrapJsonn(item));
      }
      return Map.of(PlaceHolderSetKey, list);
    }
    if (val instanceof Map<?, ?> map) {
      Map<String, Object> wrapped = new LinkedHashMap<>(map.size());
      for (Map.Entry<?, ?> e : map.entrySet()) {
        Object rawKey = wrapJsonn(e.getKey());
        wrapped.put(String.valueOf(rawKey), wrapJsonn(e.getValue()));
      }
      return wrapped;
    }
    if (val instanceof Optional<?> opt) {
      return opt.isPresent() ? wrapJsonn(opt.get()) : null;
    }
    if (val instanceof Collection<?> col) {
      List<Object> wrapped = new ArrayList<>(col.size());
      for (Object item : col) {
        wrapped.add(wrapJsonn(item));
      }
      return wrapped;
    }
    if (val.getClass().isArray() && !(val instanceof byte[])) {
      int len = Array.getLength(val);
      List<Object> wrapped = new ArrayList<>(len);
      for (int i = 0; i < len; i++) {
        wrapped.add(wrapJsonn(Array.get(val, i)));
      }
      return wrapped;
    }
    if (val.getClass().isRecord()) {
      RecordComponent[] components = val.getClass().getRecordComponents();
      Map<String, Object> recordMap = new LinkedHashMap<>(components.length);
      for (RecordComponent comp : components) {
        try {
          Method accessor = comp.getAccessor();
          if (!accessor.canAccess(val)) {
            accessor.setAccessible(true);
          }
          recordMap.put(comp.getName(), wrapJsonn(accessor.invoke(val)));
        } catch (Exception ignored) {
        }
      }
      return recordMap;
    }
    if (val instanceof UUID || val instanceof Character) {
      return val.toString();
    }
    if (val instanceof Enum<?> en) {
      return en.name();
    }
    if (val instanceof BigDecimal bd) {
      return bd.doubleValue();
    }
    if (val instanceof java.util.Date d) {
      return d.toInstant().toString();
    }
    if (val instanceof Boolean || val instanceof Number || val instanceof CharSequence) {
      return val;
    }
    return String.valueOf(val);
  } // fn: wrapJsonn

  /**
   * Converts an ordered list of untyped JSON argument values to matching target
   * parameter types.
   *
   * @param args       Untyped argument values
   * @param paramTypes Target reflection parameter types
   * @return Converted Object array ready for reflection invocation
   */
  private Object[] convertArgs(List<Object> args, Type[] paramTypes)
      throws ReflectiveOperationException {
    Object[] converted = new Object[paramTypes.length];
    for (int i = 0; i < paramTypes.length; i++) {
      Object raw = i < args.size() ? args.get(i) : null;
      converted[i] = convertArg(raw, paramTypes[i]);
    }
    return converted;
  } // fn: convertArgs

  /**
   * Converts a single value to the target type, handling primitives, boxed types,
   * Optionals, collections, and arrays.
   *
   * @param val    Raw value from JSON
   * @param target Target class type
   * @return Coerced and converted value
   */
  @SuppressWarnings({ "unchecked", "rawtypes" })
  private Object convertArg(Object val, Type targetType)
      throws ReflectiveOperationException {
    if (targetType instanceof ParameterizedType parameterizedType) {
      Class<?> rawType = (Class<?>) parameterizedType.getRawType();
      Type[] typeArguments = parameterizedType.getActualTypeArguments();
      if (rawType == Optional.class) {
        return val == null
            ? Optional.empty()
            : Optional.ofNullable(convertArg(val, typeArguments[0]));
      }
      if (Map.class.isAssignableFrom(rawType)) {
        return convertMap(val, rawType, typeArguments[0], typeArguments[1]);
      }
      if (Iterable.class.isAssignableFrom(rawType)) {
        return convertCollection(val, rawType, typeArguments[0]);
      }
      return convertArg(val, rawType);
    }
    if (targetType instanceof WildcardType wildcardType) {
      Type[] upperBounds = wildcardType.getUpperBounds();
      return upperBounds.length > 0 ? convertArg(val, upperBounds[0]) : val;
    }
    if (!(targetType instanceof Class<?> target)) {
      return val;
    }

    if (val == null) {
      if (target.isPrimitive()) {
        if (target == boolean.class)
          return false;
        if (target == byte.class)
          return (byte) 0;
        if (target == short.class)
          return (short) 0;
        if (target == int.class)
          return 0;
        if (target == long.class)
          return 0L;
        if (target == float.class)
          return 0.0f;
        if (target == double.class)
          return 0.0d;
        if (target == char.class)
          return '\0';
      }
      if (target == Optional.class) {
        return Optional.empty();
      }
      return null;
    }

    if (target == Optional.class) {
      return Optional.of(val);
    }
    if (Map.class.isAssignableFrom(target)) {
      return convertMap(val, target, Object.class, Object.class);
    }
    if (Iterable.class.isAssignableFrom(target)) {
      return convertCollection(val, target, Object.class);
    }

    if (target == int.class || target == Integer.class) {
      return val instanceof Number n ? n.intValue() : Integer.parseInt(String.valueOf(val));
    }
    if (target == long.class || target == Long.class) {
      return val instanceof Number n ? n.longValue() : Long.parseLong(String.valueOf(val));
    }
    if (target == double.class || target == Double.class) {
      return val instanceof Number n ? n.doubleValue() : Double.parseDouble(String.valueOf(val));
    }
    if (target == float.class || target == Float.class) {
      return val instanceof Number n ? n.floatValue() : Float.parseFloat(String.valueOf(val));
    }
    if (target == boolean.class || target == Boolean.class) {
      return val instanceof Boolean b ? b : Boolean.parseBoolean(String.valueOf(val));
    }
    if (target == byte.class || target == Byte.class) {
      return val instanceof Number n ? n.byteValue() : Byte.parseByte(String.valueOf(val));
    }
    if (target == short.class || target == Short.class) {
      return val instanceof Number n ? n.shortValue() : Short.parseShort(String.valueOf(val));
    }
    if (target == char.class || target == Character.class) {
      String s = String.valueOf(val);
      return s.isEmpty() ? '\0' : s.charAt(0);
    }
    if (target == String.class || target == CharSequence.class) {
      return String.valueOf(val);
    }
    if (target == BigInteger.class) {
      return new BigInteger(String.valueOf(val));
    }
    if (target == BigDecimal.class) {
      return new BigDecimal(String.valueOf(val));
    }
    if (target == UUID.class) {
      return UUID.fromString(String.valueOf(val));
    }
    if (target.isEnum()) {
      return Enum.valueOf((Class) target, String.valueOf(val));
    }
    if (target.isRecord()) {
      if (!(val instanceof Map<?, ?> map)) {
        throw new IllegalArgumentException(
            "Expected a map to construct record " + target.getName());
      }
      RecordComponent[] components = target.getRecordComponents();
      Class<?>[] componentTypes = new Class<?>[components.length];
      Object[] componentValues = new Object[components.length];
      for (int i = 0; i < components.length; i++) {
        RecordComponent component = components[i];
        componentTypes[i] = component.getType();
        componentValues[i] = convertArg(map.get(component.getName()), component.getGenericType());
      }
      Constructor<?> constructor = target.getDeclaredConstructor(componentTypes);
      if (!constructor.canAccess(null)) {
        constructor.setAccessible(true);
      }
      return constructor.newInstance(componentValues);
    }
    if (target == java.util.function.DoubleSupplier.class) {
      String seed = (val instanceof Map<?, ?> m && m.get("seed") != null) ? String.valueOf(m.get("seed")) : "0";
      long seedLong = seed.hashCode();
      java.util.Random rng = new java.util.Random(seedLong);
      return (java.util.function.DoubleSupplier) rng::nextDouble;
    }
    if (target == byte[].class) {
      if (val instanceof List<?> list) {
        byte[] arr = new byte[list.size()];
        for (int i = 0; i < list.size(); i++) {
          arr[i] = ((Number) list.get(i)).byteValue();
        }
        return arr;
      }
      if (val instanceof byte[] b)
        return b;
    }
    if (target.isArray()) {
      Class<?> comp = target.getComponentType();
      if (val instanceof List<?> list) {
        Object arr = Array.newInstance(comp, list.size());
        for (int i = 0; i < list.size(); i++) {
          Array.set(arr, i, convertArg(list.get(i), comp));
        }
        return arr;
      }
    }
    return val;
  } // fn: convertArg

  private Object convertCollection(Object val, Class<?> target, Type elementType)
      throws ReflectiveOperationException {
    if (val == null)
      return null;
    if (!(val instanceof Collection<?> values)) {
      throw new IllegalArgumentException(
          "Expected a collection to construct collection " + target.getName());
    }

    Collection<Object> converted;
    if (SortedSet.class.isAssignableFrom(target)) {
      converted = new TreeSet<>();
    } else if (target == HashSet.class) {
      converted = new HashSet<>();
    } else if (Set.class.isAssignableFrom(target)) {
      converted = new LinkedHashSet<>();
    } else if (target == PriorityQueue.class) {
      converted = new PriorityQueue<>();
    } else if (target == ArrayDeque.class) {
      converted = new ArrayDeque<>();
    } else if (target == Stack.class) {
      converted = new Stack<>();
    } else if (target == Vector.class) {
      converted = new Vector<>();
    } else if (target == LinkedList.class || Queue.class.isAssignableFrom(target)
        || Deque.class.isAssignableFrom(target)) {
      converted = new LinkedList<>();
    } else if (!target.isInterface() && !Modifier.isAbstract(target.getModifiers())) {
      Object instance = target.getDeclaredConstructor().newInstance();
      if (!(instance instanceof Collection<?> collection)) {
        throw new IllegalArgumentException(
            "Unsupported collection type " + target.getName());
      }
      @SuppressWarnings("unchecked")
      Collection<Object> typedCollection = (Collection<Object>) collection;
      converted = typedCollection;
    } else {
      converted = new ArrayList<>();
    }

    for (Object value : values) {
      converted.add(convertArg(value, elementType));
    }
    return converted;
  } // fn: convertCollection

  private Object convertMap(
      Object val,
      Class<?> target,
      Type keyType,
      Type valueType) throws ReflectiveOperationException {
    if (val == null)
      return null;
    if (!(val instanceof Map<?, ?> values)) {
      throw new IllegalArgumentException(
          "Expected a map to construct map " + target.getName());
    }

    Map<Object, Object> converted;
    if (SortedMap.class.isAssignableFrom(target)) {
      converted = new TreeMap<>();
    } else if (target == HashMap.class) {
      converted = new HashMap<>();
    } else if (!target.isInterface() && !Modifier.isAbstract(target.getModifiers())) {
      Object instance = target.getDeclaredConstructor().newInstance();
      if (!(instance instanceof Map<?, ?> map)) {
        throw new IllegalArgumentException("Unsupported map type " + target.getName());
      }
      @SuppressWarnings("unchecked")
      Map<Object, Object> typedMap = (Map<Object, Object>) map;
      converted = typedMap;
    } else {
      converted = new LinkedHashMap<>();
    }

    for (Map.Entry<?, ?> entry : values.entrySet()) {
      converted.put(
          convertArg(entry.getKey(), keyType),
          convertArg(entry.getValue(), valueType));
    }
    return converted;
  } // fn: convertMap

  /**
   * Validates that the default target class and method can be loaded and
   * resolved across the class hierarchy.
   *
   * @throws Exception On class or method resolution failure
   */
  private void validateTarget() throws Exception {
    if (defaultClassName != null && !defaultClassName.isEmpty()) {
      Class<?> targetClass = classLoader.loadClass(defaultClassName);
      if (defaultMethodName != null && !defaultMethodName.isEmpty()) {
        boolean foundMethod = false;
        // Note: NaNofuzz currently only targets static methods. When support for
        // instance/class methods is added, this validation will need to be updated
        // to inspect method modifiers and verify a suitable constructor is available.
        for (Method m : getAllMethods(targetClass)) {
          if (isMethodNameMatch(m.getName(), defaultMethodName)) {
            foundMethod = true;
            break;
          }
        }
        if (!foundMethod) {
          throw new NoSuchMethodException("Method '" + defaultMethodName + "' not found in class " + defaultClassName);
        }
      }
    }
  } // fn: validateTarget

  /**
   * Sends a structured error result to the parent process and parks on stdin
   * until killed by the parent process.
   *
   * @param out Destination protocol stream
   * @param t   The error to report
   */
  private static void sendErrorAndPark(DataOutputStream out, Throwable t) {
    try {
      Map<String, Object> errorResp = new LinkedHashMap<>();
      errorResp.put("tag", "error");
      errorResp.put("name", t.getClass().getSimpleName());
      errorResp.put("message", t.getMessage() != null ? t.getMessage() : t.toString());
      errorResp.put("stack", getStackTrace(t));
      errorResp.put("source", "host");
      errorResp.put("seq", -1);

      byte[] respBytes = MAPPER.writeValueAsBytes(errorResp);
      synchronized (out) {
        out.writeInt(respBytes.length);
        out.write(respBytes);
        out.flush();
      }
      while (System.in.read() != -1) {
        // Park until stdin reaches EOF (parent closes pipe or kills process)
      }
    } catch (IOException ignored) {
      // Stream closed or broken pipe upon process shutdown
    }
  } // fn: sendErrorAndPark

  /**
   * Extracts a stack trace string from a Throwable.
   *
   * @param t The throwable to inspect
   * @return Full stack trace string
   */
  private static String getStackTrace(Throwable t) {
    StringWriter sw = new StringWriter();
    t.printStackTrace(new PrintWriter(sw));
    return sw.toString();
  } // fn: getStackTrace

  /**
   * Main entry point for the JVM runner host process.
   *
   * @param args Command-line arguments [defaultClass, defaultMethod, classesDir]
   */
  public static void main(String[] args) {
    PrintStream originalOut = System.out;
    // Redirect stdout to stderr so user System.out calls do not corrupt protocol
    // framing
    System.setOut(new PrintStream(new ByteArrayOutputStream() {
      @Override
      public void flush() throws IOException {
        System.err.write(buf, 0, count);
        reset();
      }
    }));

    String defaultClass = args.length > 0 ? args[0] : "";
    String defaultMethod = args.length > 1 ? args[1] : "";
    String classesDir = args.length > 2 ? args[2] : "";

    DataOutputStream protocolStream = new DataOutputStream(originalOut);
    try {
      JavaRunnerHost host = new JavaRunnerHost(defaultClass, defaultMethod, classesDir, protocolStream);
      host.runLoop();
    } catch (Throwable t) {
      sendErrorAndPark(protocolStream, t);
    }
  } // fn: main

  /**
   * Custom URLClassLoader that instruments classes loaded from target classpaths
   * using JaCoCo bytecode instrumentation for coverage measurement.
   */
  public static class InstrumentingClassLoader extends URLClassLoader {
    private final Instrumenter instrumenter;
    private final Map<String, byte[]> originalBytecode;

    public InstrumentingClassLoader(
        URL[] urls,
        ClassLoader parent,
        Instrumenter instrumenter,
        Map<String, byte[]> originalBytecode) {
      super(urls, parent);
      this.instrumenter = instrumenter;
      this.originalBytecode = originalBytecode;
    } // fn: InstrumentingClassLoader

    @Override
    public Class<?> loadClass(String name) throws ClassNotFoundException {
      return loadClass(name, false);
    } // fn: loadClass

    @Override
    protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
      synchronized (getClassLoadingLock(name)) {
        Class<?> c = findLoadedClass(name);
        if (c == null) {
          if (instrumenter != null && !name.startsWith("java.") && !name.startsWith("javax.")
              && !name.startsWith("com.nanofuzz.runtime.")) {
            URL res = findResource(name.replace('.', '/') + ".class");
            if (res != null) {
              try (InputStream is = res.openStream()) {
                byte[] orig = is.readAllBytes();
                originalBytecode.put(name, orig);
                byte[] inst = instrumenter.instrument(orig, name);
                c = defineClass(name, inst, 0, inst.length);
              } catch (Exception e) {
                System.err.println(
                    "Nanofuzz Instrumentation Error: Failed to instrument class " + name + ": " + e.getMessage());
                e.printStackTrace(System.err);
                throw new ClassFormatError("Failed to instrument class " + name + ": " + e.getMessage());
              }
            }
          }
          if (c == null) {
            c = super.loadClass(name, false);
          }
        }
        if (resolve) {
          resolveClass(c);
        }
        return c;
      }
    } // fn: loadClass
  } // class: InstrumentingClassLoader
} // class: JavaRunnerHost
