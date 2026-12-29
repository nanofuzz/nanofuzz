let version = "0.4.3"

type exception_cause = {
  name : string;
  message : string;
  stack : string option;
  is_panic : bool option;
}

type exception_details = {
  name : string;
  message : string;
  stack : string option;
  is_panic : bool option;
  cause : exception_cause option;
}

type fuzz_test_result = {
  inputs : Yojson.Safe.t list;
  out : Yojson.Safe.t;
  exception_ : bool;
  timeout : bool;
  exception_details : exception_details option;
}

let make_fuzz_test_result ~inputs ~out ~exception_ ~timeout =
  { inputs; out; exception_; timeout; exception_details = None }

let make_fuzz_test_result_with_details ~inputs ~out ~exception_ ~timeout ~exception_details =
  { inputs; out; exception_; timeout; exception_details }

let get_in idx res =
  if idx >= 0 && idx < List.length res.inputs then
    Some (List.nth res.inputs idx)
  else
    None

let get_out res = res.out

let get_exception_details res = res.exception_details

let exception_cause_to_yojson (c : exception_cause) : Yojson.Safe.t =
  let fields = [
    ("name", `String c.name);
    ("message", `String c.message);
  ] in
  let fields = match c.stack with Some s -> ("stack", `String s) :: fields | None -> fields in
  let fields = match c.is_panic with Some b -> ("isPanic", `Bool b) :: fields | None -> fields in
  `Assoc (List.rev fields)

let exception_details_to_yojson (d : exception_details) : Yojson.Safe.t =
  let fields = [
    ("name", `String d.name);
    ("message", `String d.message);
  ] in
  let fields = match d.stack with Some s -> ("stack", `String s) :: fields | None -> fields in
  let fields = match d.is_panic with Some b -> ("isPanic", `Bool b) :: fields | None -> fields in
  let fields = match d.cause with Some c -> ("cause", exception_cause_to_yojson c) :: fields | None -> fields in
  `Assoc (List.rev fields)

let fuzz_test_result_to_yojson res =
  let base = [
    ("in", `List res.inputs);
    ("out", res.out);
    ("exception", `Bool res.exception_);
    ("timeout", `Bool res.timeout);
  ] in
  match res.exception_details with
  | None -> `Assoc base
  | Some d -> `Assoc (base @ [("exceptionDetails", exception_details_to_yojson d)])

let exception_cause_of_yojson = function
  | `Assoc fields ->
    let name = match List.assoc_opt "name" fields with Some (`String s) -> s | _ -> "Exception" in
    let message = match List.assoc_opt "message" fields with Some (`String s) -> s | _ -> "" in
    let stack = match List.assoc_opt "stack" fields with Some (`String s) -> Some s | _ -> None in
    let is_panic = match List.assoc_opt "isPanic" fields with Some (`Bool b) -> Some b | _ -> None in
    Ok { name; message; stack; is_panic }
  | _ -> Error "Expected object for exception_cause"

let exception_details_of_yojson = function
  | `Assoc fields ->
    let name = match List.assoc_opt "name" fields with Some (`String s) -> s | _ -> "Exception" in
    let message = match List.assoc_opt "message" fields with Some (`String s) -> s | _ -> "" in
    let stack = match List.assoc_opt "stack" fields with Some (`String s) -> Some s | _ -> None in
    let is_panic = match List.assoc_opt "isPanic" fields with Some (`Bool b) -> Some b | _ -> None in
    let cause =
      match List.assoc_opt "cause" fields with
      | Some y -> (match exception_cause_of_yojson y with Ok c -> Some c | Error _ -> None)
      | None -> None
    in
    Ok { name; message; stack; is_panic; cause }
  | _ -> Error "Expected object for exception_details"

let fuzz_test_result_of_yojson = function
  | `Assoc fields ->
    let inputs =
      match List.assoc_opt "in" fields with
      | Some (`List l) -> Ok l
      | Some _ -> Error "'in' must be a list"
      | None -> Ok []
    in
    let out =
      match List.assoc_opt "out" fields with
      | Some v -> Ok v
      | None -> Ok `Null
    in
    let exception_ =
      match List.assoc_opt "exception" fields with
      | Some (`Bool b) -> Ok b
      | Some _ -> Error "'exception' must be a boolean"
      | None -> Ok false
    in
    let timeout =
      match List.assoc_opt "timeout" fields with
      | Some (`Bool b) -> Ok b
      | Some _ -> Error "'timeout' must be a boolean"
      | None -> Ok false
    in
    let exception_details =
      match List.assoc_opt "exceptionDetails" fields with
      | Some y -> (match exception_details_of_yojson y with Ok d -> Some d | Error _ -> None)
      | None -> None
    in
    (match (inputs, out, exception_, timeout) with
     | Ok inputs, Ok out, Ok exception_, Ok timeout ->
       Ok { inputs; out; exception_; timeout; exception_details }
     | Error e, _, _, _
     | _, Error e, _, _
     | _, _, Error e, _
     | _, _, _, Error e -> Error e)
  | _ -> Error "Expected an object for fuzz_test_result"

let fuzz_test_result_to_json_string res =
  Yojson.Safe.to_string (fuzz_test_result_to_yojson res)

let fuzz_test_result_of_json_string str =
  try
    let json = Yojson.Safe.from_string str in
    fuzz_test_result_of_yojson json
  with Yojson.Json_error msg -> Error msg

type validator_result =
  | Pass
  | Fail
  | Unknown

let validator_result_to_string = function
  | Pass -> "pass"
  | Fail -> "fail"
  | Unknown -> "unknown"

let validator_result_of_string = function
  | "pass" -> Pass
  | "fail" -> Fail
  | _ -> Unknown

let validator_result_of_bool = function
  | true -> Pass
  | false -> Fail

exception Unsatisfied_assumption of string

let assume ?(message = "Unsatisfied assumption") condition =
  if not condition then raise (Unsatisfied_assumption message)

exception Assertion_failure of string

let assert_true ?(message = "Assertion failed") condition =
  if not condition then raise (Assertion_failure message)

let assert_equal ?(message = "Values are not equal") a b =
  if a <> b then raise (Assertion_failure message)

let assert_eq = assert_equal

let rec msgpck_to_yojson : Msgpck.t -> Yojson.Safe.t = function
  | Nil -> `Null
  | Bool b -> `Bool b
  | Int n -> `Int n
  | Int32 n -> `Int (Int32.to_int n)
  | Int64 n -> `Intlit (Int64.to_string n)
  | Uint32 n -> `Int (Int32.to_int n)
  | Uint64 n -> `Intlit (Int64.to_string n)
  | Float f -> `Float f
  | Float32 f -> `Float (Int32.float_of_bits f)
  | String s -> `String s
  | Bytes s -> `String s
  | Ext (_, s) -> `String s
  | List l -> `List (List.map msgpck_to_yojson l)
  | Map m ->
    (match List.find_opt (fun (k, _) -> k = Msgpck.String "____JSONN____61581952310____BIGINT____") m with
     | Some (_, Msgpck.String s) -> `Intlit s
     | _ ->
       let assoc =
         List.map
           (fun (k, v) ->
             let key =
               match k with
               | Msgpck.String s -> s
               | _ -> Msgpck.show k
             in
             (key, msgpck_to_yojson v))
           m
       in
       `Assoc assoc)

let rec implicit_oracle_value (v : Yojson.Safe.t) : bool =
  match v with
  | `Null -> false
  | `Float f ->
    (match classify_float f with
     | FP_nan | FP_infinite -> false
     | _ -> true)
  | `List l -> List.for_all implicit_oracle_value l
  | `Assoc pairs -> List.for_all (fun (_, v) -> implicit_oracle_value v) pairs
  | _ -> true

module Coverage = struct
  type file_coverage = {
    path : string;
    s : (string, int) Hashtbl.t;
    f : (string, int) Hashtbl.t;
    b : (string, int list) Hashtbl.t;
  }

  type file_counters = {
    stmts : int array;
    fns : int array;
    branches : int array array;
  }

  let files : file_counters array ref = ref [||]

  let saturating_increment count =
    if count < max_int then count + 1 else count

  let initialize manifest =
    let max_file_id =
      List.fold_left (fun max_id (file_id, _, _, _, _) -> max max_id file_id) (-1) manifest
    in
    let empty_counters = { stmts = [||]; fns = [||]; branches = [||] } in
    let counters = Array.make (max_file_id + 1) empty_counters in
    List.iter
      (fun (file_id, path, stmt_count, fn_count, branch_arms) ->
        let branch_count =
          List.fold_left (fun count (branch_id, _) -> max count (branch_id + 1)) 0 branch_arms
        in
        let branches = Array.make branch_count [||] in
        List.iter
          (fun (branch_id, arm_count) ->
            branches.(branch_id) <- Array.make arm_count 0)
          branch_arms;
        counters.(file_id) <- {
          stmts = Array.make stmt_count 0;
          fns = Array.make fn_count 0;
          branches;
        })
      manifest;
    files := counters

  let hit_stmt file_id id =
    let counts = (!files).(file_id).stmts in
    counts.(id) <- saturating_increment counts.(id)

  let hit_fn file_id id =
    let counts = (!files).(file_id).fns in
    counts.(id) <- saturating_increment counts.(id)

  let hit_branch file_id branch_id arm_id =
    let counts = (!files).(file_id).branches.(branch_id) in
    counts.(arm_id) <- saturating_increment counts.(arm_id)

  let reset () =
    Array.iter
      (fun counters ->
        Array.fill counters.stmts 0 (Array.length counters.stmts) 0;
        Array.fill counters.fns 0 (Array.length counters.fns) 0;
        Array.iter
          (fun branch -> Array.fill branch 0 (Array.length branch) 0)
          counters.branches)
      !files

  let take_multi_hits manifest =
    let result = Hashtbl.create 16 in
    List.iter
      (fun (file_id, path, _, _, branch_arms) ->
        let counters = (!files).(file_id) in
        let s = Hashtbl.create 16 in
        Array.iteri
          (fun id count ->
            if count > 0 then Hashtbl.add s (string_of_int id) count)
          counters.stmts;
        let f = Hashtbl.create 16 in
        Array.iteri
          (fun id count ->
            if count > 0 then Hashtbl.add f (string_of_int id) count)
          counters.fns;
        let b = Hashtbl.create 16 in
        List.iter
          (fun (bid, arm_count) ->
            let arm_hits = counters.branches.(bid) in
            assert (Array.length arm_hits = arm_count);
            Hashtbl.add b (string_of_int bid) (Array.to_list arm_hits))
          branch_arms;
        Hashtbl.replace result path { path; s; f; b })
      manifest;
    reset ();
    result

  let take_file_hits file_id path branch_arms =
    let counters = (!files).(file_id) in
    let manifest =
      [ (file_id, path, Array.length counters.stmts, Array.length counters.fns, branch_arms) ]
    in
    let map = take_multi_hits manifest in
    match Hashtbl.find_opt map path with
    | Some cov -> cov
    | None ->
      { path; s = Hashtbl.create 0; f = Hashtbl.create 0; b = Hashtbl.create 0 }

  let file_coverage_to_yojson (cov : file_coverage) : Yojson.Safe.t =
    let s_assoc =
      Hashtbl.fold (fun k v acc -> (k, `Int v) :: acc) cov.s []
    in
    let f_assoc =
      Hashtbl.fold (fun k v acc -> (k, `Int v) :: acc) cov.f []
    in
    let b_assoc =
      Hashtbl.fold
        (fun k v acc -> (k, `List (List.map (fun count -> `Int count) v)) :: acc)
        cov.b []
    in
    `Assoc [
      ("path", `String cov.path);
      ("s", `Assoc s_assoc);
      ("f", `Assoc f_assoc);
      ("b", `Assoc b_assoc);
    ]

  let file_coverage_to_msgpck (cov : file_coverage) : Msgpck.t =
    let s_map =
      Hashtbl.fold
        (fun k v acc -> (Msgpck.String k, Msgpck.Int v) :: acc)
        cov.s []
    in
    let f_map =
      Hashtbl.fold
        (fun k v acc -> (Msgpck.String k, Msgpck.Int v) :: acc)
        cov.f []
    in
    let b_map =
      Hashtbl.fold
        (fun k v acc ->
          (Msgpck.String k, Msgpck.List (List.map (fun count -> Msgpck.Int count) v)) :: acc)
        cov.b []
    in
    Msgpck.Map [
      (Msgpck.String "path", Msgpck.String cov.path);
      (Msgpck.String "s", Msgpck.Map s_map);
      (Msgpck.String "f", Msgpck.Map f_map);
      (Msgpck.String "b", Msgpck.Map b_map);
    ]
end
