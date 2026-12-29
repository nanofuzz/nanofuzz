open Nanofuzz_runtime

exception Put_timeout

let read_exact ic len =
  let buf = Bytes.create len in
  really_input ic buf 0 len;
  Bytes.to_string buf

let read_msg ic =
  let len_bytes = Bytes.create 4 in
  try
    really_input ic len_bytes 0 4;
    let b0 = Char.code (Bytes.get len_bytes 0) in
    let b1 = Char.code (Bytes.get len_bytes 1) in
    let b2 = Char.code (Bytes.get len_bytes 2) in
    let b3 = Char.code (Bytes.get len_bytes 3) in
    let len = (b0 lsl 24) lor (b1 lsl 16) lor (b2 lsl 8) lor b3 in
    Some (read_exact ic len)
  with End_of_file -> None

let write_msg oc msg =
  let len = String.length msg in
  let b0 = Char.chr ((len lsr 24) land 0xFF) in
  let b1 = Char.chr ((len lsr 16) land 0xFF) in
  let b2 = Char.chr ((len lsr 8) land 0xFF) in
  let b3 = Char.chr (len land 0xFF) in
  output_char oc b0;
  output_char oc b1;
  output_char oc b2;
  output_char oc b3;
  output_string oc msg;
  flush oc

let send_msgpck oc (msg : Msgpck.t) =
  let bytes_buf = Msgpck.String.to_string msg in
  write_msg oc (Bytes.to_string bytes_buf)

let manifest : (int * string * int * int * (int * int) list) list = [
  /* __NANOFUZZ_COVERAGE_MANIFEST__ */
]

let () = Coverage.initialize manifest

let cov_to_msgpck () : Msgpck.t =
  let map = Coverage.take_multi_hits manifest in
  let assoc = Hashtbl.fold (fun path cov acc ->
    (Msgpck.String path, Coverage.file_coverage_to_msgpck cov) :: acc
  ) map [] in
  Msgpck.Map assoc

let find_key k = function
  | Msgpck.Map l ->
    (match List.find_opt (fun (mk, _) -> mk = Msgpck.String k) l with
     | Some (_, v) -> v
     | None -> Msgpck.Nil)
  | _ -> Msgpck.Nil

let get_int = function
  | Msgpck.Int n -> n
  | Msgpck.Int32 n -> Int32.to_int n
  | Msgpck.Int64 n -> Int64.to_int n
  | Msgpck.Uint32 n -> Int32.to_int n
  | Msgpck.Uint64 n -> Int64.to_int n
  | Msgpck.String s -> (try int_of_string s with _ -> 0)
  | Msgpck.Map m ->
    (match List.find_opt (fun (k, _) -> k = Msgpck.String "____JSONN____61581952310____BIGINT____") m with
     | Some (_, Msgpck.String s) -> (try int_of_string s with _ -> 0)
     | _ -> 0)
  | _ -> 0

let get_int32 = function
  | Msgpck.Int n -> Int32.of_int n
  | Msgpck.Int32 n -> n
  | Msgpck.Int64 n -> Int64.to_int32 n
  | Msgpck.Uint32 n -> n
  | Msgpck.String s -> (try Int32.of_string s with _ -> 0l)
  | Msgpck.Map m ->
    (match List.find_opt (fun (k, _) -> k = Msgpck.String "____JSONN____61581952310____BIGINT____") m with
     | Some (_, Msgpck.String s) -> (try Int32.of_string s with _ -> 0l)
     | _ -> 0l)
  | _ -> 0l

let get_int64 = function
  | Msgpck.Int n -> Int64.of_int n
  | Msgpck.Int64 n -> n
  | Msgpck.Int32 n -> Int64.of_int32 n
  | Msgpck.Uint64 n -> n
  | Msgpck.String s -> (try Int64.of_string s with _ -> 0L)
  | Msgpck.Map m ->
    (match List.find_opt (fun (k, _) -> k = Msgpck.String "____JSONN____61581952310____BIGINT____") m with
     | Some (_, Msgpck.String s) -> (try Int64.of_string s with _ -> 0L)
     | _ -> 0L)
  | _ -> 0L

let get_nativeint = function
  | Msgpck.Int n -> Nativeint.of_int n
  | Msgpck.Int32 n -> Nativeint.of_int32 n
  | Msgpck.Int64 n -> Int64.to_nativeint n
  | Msgpck.String s -> (try Nativeint.of_string s with _ -> 0n)
  | Msgpck.Map m ->
    (match List.find_opt (fun (k, _) -> k = Msgpck.String "____JSONN____61581952310____BIGINT____") m with
     | Some (_, Msgpck.String s) -> (try Nativeint.of_string s with _ -> 0n)
     | _ -> 0n)
  | _ -> 0n

let get_float = function
  | Msgpck.Float f -> f
  | Msgpck.Int n -> float_of_int n
  | Msgpck.Int32 n -> Int32.to_float n
  | Msgpck.Int64 n -> Int64.to_float n
  | _ -> 0.0

let get_bool = function
  | Msgpck.Bool b -> b
  | _ -> false

let get_string = function
  | Msgpck.String s -> s
  | Msgpck.Bytes s -> s
  | _ -> ""

let get_bytes = function
  | Msgpck.Bytes s -> Bytes.of_string s
  | Msgpck.String s -> Bytes.of_string s
  | Msgpck.List l ->
    let b = Bytes.create (List.length l) in
    List.iteri (fun i item -> Bytes.set b i (Char.chr (get_int item land 0xFF))) l;
    b
  | _ -> Bytes.empty

let get_list = function
  | Msgpck.List l -> l
  | _ -> []

let get_map = function
  | Msgpck.Map m -> m
  | _ -> []

let () =
  Random.self_init ();
  set_binary_mode_in stdin true;
  set_binary_mode_out stdout true;
  Printexc.record_backtrace true;

  (* Send READY handshake message *)
  send_msgpck stdout (Msgpck.String "READY");

  (* Send initial static coverage metadata *)
  let static_cov_json = {|/* __NANOFUZZ_STATIC_COV_JSON__ */|} in
  send_msgpck stdout (Msgpck.String static_cov_json);

  let rec loop () =
    match read_msg stdin with
    | None -> ()
    | Some payload ->
      let msg =
        try
          let (_, m) = Msgpck.String.read payload in
          m
        with exn ->
          let err_resp = Msgpck.Map [
            (Msgpck.String "tag", Msgpck.String "error");
            (Msgpck.String "name", Msgpck.String "PayloadDeserializationError");
            (Msgpck.String "message", Msgpck.String ("Failed to parse payload: " ^ Printexc.to_string exn));
            (Msgpck.String "source", Msgpck.String "put");
            (Msgpck.String "seq", Msgpck.Int (-1));
            (Msgpck.String "runTime", Msgpck.Float 0.0);
          ] in
          send_msgpck stdout err_resp;
          Msgpck.Nil
      in
      if msg <> Msgpck.Nil then begin
        let seq = get_int (find_key "seq" msg) in
        let args = get_list (find_key "args" msg) in
        let timeout_ms = get_int (find_key "timeout" msg) in
        let validators =
          match find_key "validators" msg with
          | Msgpck.List l ->
            List.filter_map (function Msgpck.String s -> Some s | _ -> None) l
          | _ -> []
        in

        (* Propagate dynamic environment variables (e.g. NANOFUZZ_PROVENANCE) *)
        let () =
          match find_key "env" msg with
          | Msgpck.Map env_entries ->
            List.iter (function
              | (Msgpck.String k, Msgpck.String v) ->
                (try Unix.putenv k v with _ -> ())
              | _ -> ()
            ) env_entries
          | _ -> ()
        in

        let repetitions =
          match find_key "repetitions" msg with
          | Msgpck.Int r -> max 1 r
          | _ -> 1
        in
        let start_run = Unix.gettimeofday () in
        let results = ref [] in
        for _rep = 1 to repetitions do
          Coverage.reset ();

          (* Argument conversions are repeated so each run gets fresh values. *)
          let deser_res =
            try
              /* __NANOFUZZ_ARG_CONVERSIONS__ */
              Ok (/* __NANOFUZZ_CALL_ARGS__ */)
            with
            | Failure err_msg -> Error ("Argument deserialization error: " ^ err_msg)
            | exn -> Error ("Argument deserialization error: " ^ Printexc.to_string exn)
          in

          let items =
            match deser_res with
            | Error err_msg ->
              [Msgpck.Map [
                (Msgpck.String "tag", Msgpck.String "error");
                (Msgpck.String "name", Msgpck.String "DeserializationError");
                (Msgpck.String "message", Msgpck.String err_msg);
                (Msgpck.String "source", Msgpck.String "put");
                (Msgpck.String "coverageData", cov_to_msgpck ());
              ]]
            | Ok (/* __NANOFUZZ_CALL_ARGS_PAT__ */) ->
              let run_with_timeout fn =
                if timeout_ms > 0 && not Sys.win32 then begin
                  Sys.set_signal Sys.sigalrm (Sys.Signal_handle (fun _ -> raise Put_timeout));
                  ignore (Unix.setitimer Unix.ITIMER_REAL { Unix.it_interval = 0.0; Unix.it_value = (float_of_int timeout_ms) /. 1000.0 })
                end;
                let res =
                  try
                    let r = fn () in
                    if timeout_ms > 0 && not Sys.win32 then
                      ignore (Unix.setitimer Unix.ITIMER_REAL { Unix.it_interval = 0.0; Unix.it_value = 0.0 });
                    r
                  with
                  | Put_timeout ->
                    if not Sys.win32 then
                      ignore (Unix.setitimer Unix.ITIMER_REAL { Unix.it_interval = 0.0; Unix.it_value = 0.0 });
                    Error `Timeout
                  | Unsatisfied_assumption skip_msg ->
                    if timeout_ms > 0 && not Sys.win32 then
                      ignore (Unix.setitimer Unix.ITIMER_REAL { Unix.it_interval = 0.0; Unix.it_value = 0.0 });
                    Error (`Skip skip_msg)
                  | exn ->
                    if timeout_ms > 0 && not Sys.win32 then
                      ignore (Unix.setitimer Unix.ITIMER_REAL { Unix.it_interval = 0.0; Unix.it_value = 0.0 });
                    let bt = Printexc.get_backtrace () in
                    Error (`Exn (Printexc.to_string exn, bt))
                in
                res
              in
              let is_timeout = ref false in
              let call_res =
                let use_alarm = timeout_ms > 0 && not Sys.win32 in
                let old_handler =
                  if use_alarm then
                    Sys.signal Sys.sigalrm (Sys.Signal_handle (fun _ -> raise (Failure "Nanofuzz_PUT_Timeout")))
                  else Sys.Signal_default
                in
                let () =
                  if use_alarm then begin
                    let sec = float_of_int timeout_ms /. 1000.0 in
                    ignore (Unix.setitimer Unix.ITIMER_REAL { Unix.it_interval = 0.0; Unix.it_value = sec })
                  end
                in
                let res =
                  try
                    /* __NANOFUZZ_FN_CALL__ */
                  with
                  | Failure msg when msg = "Nanofuzz_PUT_Timeout" ->
                    is_timeout := true;
                    Error (`Timeout)
                  | Unsatisfied_assumption skip_msg -> Error (`Skip skip_msg)
                  | exn ->
                    let bt = Printexc.get_backtrace () in
                    Error (`Exn (Printexc.to_string exn, bt))
                in
                if use_alarm then begin
                  ignore (Unix.setitimer Unix.ITIMER_REAL { Unix.it_interval = 0.0; Unix.it_value = 0.0 });
                  Sys.set_signal Sys.sigalrm old_handler
                end;
                res
              in

              match call_res with
              | Error (`Timeout) ->
                let val_results = ref [] in
                let cur_out = Msgpck.Nil in
                let is_exn = false in
                let is_timeout = true in
                let exn_msg = "" in
                let bt = "" in
                /* __NANOFUZZ_VALIDATORS__ */
                let val_assoc =
                  if !val_results = [] then []
                  else [ (Msgpck.String "validators", Msgpck.Map !val_results) ]
                in
                [Msgpck.Map ([
                  (Msgpck.String "tag", Msgpck.String "timeout");
                  (Msgpck.String "coverageData", cov_to_msgpck ());
                ] @ val_assoc)]
              | Error (`Skip skip_msg) ->
                [Msgpck.Map [
                  (Msgpck.String "tag", Msgpck.String "skip");
                  (Msgpck.String "message", Msgpck.String skip_msg);
                  (Msgpck.String "coverageData", cov_to_msgpck ());
                ]]
              | Error (`Exn (exn_msg, bt)) ->
                let val_results = ref [] in
                let cur_out = Msgpck.Nil in
                let is_exn = true in
                let is_timeout = false in
                /* __NANOFUZZ_VALIDATORS__ */
                let val_assoc =
                  if !val_results = [] then []
                  else [ (Msgpck.String "validators", Msgpck.Map !val_results) ]
                in
                [Msgpck.Map ([
                  (Msgpck.String "tag", Msgpck.String "error");
                  (Msgpck.String "name", Msgpck.String "Exception");
                  (Msgpck.String "message", Msgpck.String exn_msg);
                  (Msgpck.String "stack", Msgpck.String bt);
                  (Msgpck.String "source", Msgpck.String "put");
                  (Msgpck.String "coverageData", cov_to_msgpck ());
                ] @ val_assoc)]
              | Ok out_msgpck ->
                let is_exn = false in
                let is_timeout = false in
                let exn_msg = "" in
                let bt = "" in
                let eval_item_validators cur_out =
                  let val_results = ref [] in
                  /* __NANOFUZZ_VALIDATORS__ */
                  if !val_results = [] then []
                  else [ (Msgpck.String "validators", Msgpck.Map !val_results) ]
                in
                let items =
                  match out_msgpck with
                  | Msgpck.List l ->
                    List.map (fun v ->
                      Msgpck.Map ([
                        (Msgpck.String "tag", Msgpck.String "value");
                        (Msgpck.String "value", v);
                      ] @ eval_item_validators v)
                    ) l
                  | single ->
                    [Msgpck.Map ([
                      (Msgpck.String "tag", Msgpck.String "value");
                      (Msgpck.String "value", single);
                    ] @ eval_item_validators single)]
                in
                let cov_msg = cov_to_msgpck () in
                List.map (function
                  | Msgpck.Map m ->
                    Msgpck.Map ((Msgpck.String "coverageData", cov_msg) :: m)
                  | other -> other
                ) items
          in
          results := List.rev_append items !results
        done;

        let response = Msgpck.Map [
          (Msgpck.String "results", Msgpck.List (List.rev !results));
          (Msgpck.String "seq", Msgpck.Int seq);
          (Msgpck.String "runTime", Msgpck.Float ((Unix.gettimeofday () -. start_run) *. 1000.0));
        ] in
        send_msgpck stdout response;
        loop ()
      end
  in
  loop ()
