# What the MongoDB tests assume

The engines plan (`Chopmark engines refactor 2026-12-18/PLAN.md`, sections 2, 3 and 7) says what
the MongoDB adapter must do. It does not always say how it looks from outside, or what the
server-free code's functions are called. Where it does not, the tests assume what is written
here. The builder matches each assumption, or comes back to the test author (T3) with the
reason; a test is never changed silently to fit the build. Where an assumption is about words,
the tests match the facts the words carry (the object, the field, the reason), not every
character, unless the plan or the owner's design gives the sentence; then they match it exactly.

Groups: **R**, the Rust interface of the server-free code; **A**, what the agent, the person and
the database see; **H**, the test rig; **P**, places where T3 believes the plan is wrong or
underspecified (read these first).

## P. Findings against the plan

- **P1. The agent's key order and duplicate keys are lost before Chopmark sees them.** `mcp.rs`
  parses the whole request into `serde_json::Value`, and plan 2.3's `parse_proposal` takes a
  `&serde_json::Value`. serde_json here has no `preserve_order`, so every object's keys come out
  sorted, and of two keys of one name the last silently wins. For MongoDB that means: an
  inserted document's field order is not the agent's (the page shows the server's after image,
  so this is misleading, not unsafe); two keys of one name are never refused; a read's `sort`
  ({total: -1, _id: 1}) is reordered, so results come back in another order than asked.
  Recommendation: for MongoDB, parse `propose` and `read` arguments from the raw text of the
  request (`RawValue` in `mcp.rs`) with an order-keeping parser that refuses duplicate keys.
  Tests: `mg_u_06_two_keys_*`, `mg_u_06_the_agents_field_order_*`, MG-U-17's duplicate filter,
  `mg_u_17_ordinary_*` (sort order). Assumption R8 and R9 therefore take text, not a `Value`.
- **P2. The record's `documents` as a `serde_json::Value` re-sorts any object inside it.** An
  `_id` that is a document ({b, a} is not {a, b}) and the agent's `asked` would lose their order
  when the record is saved. The tests assume `id` and `asked` are strings (R25), and the agent's
  `status` gives values as strings of Canonical Extended JSON (R22, A7) for the same reason.
- **P3. Where the marker collections live.** Plan 7.7 names `chopmark.applied`; 7.8 says the
  roles are made in the application database and nothing is in admin but the users. MongoDB
  allows a role made outside admin to hold privileges only on its own database (manual,
  createRole). So the markers must be collections named `chopmark.applied` and
  `chopmark.installation` in the application database (a collection name may hold a dot), not a
  database `chopmark`. The tests assume that (A4); MG-F-21 checks the rule on the server.
- **P4. The installation id.** Plan 3.1's table says `installationId` is
  `chopmark.installation._id`; 7.7 says the document is `{_id: "only", id, createdAt}`. The tests
  follow 7.7: the id is the `id` field.
- **P5. MG-L-14's expected outcome.** When the commit request itself is lost, the transaction is
  still open on the server until transactionLifetimeLimitSeconds. Recovery's first step (plan
  7.6, a commit retry with the same lsid and txnNumber) will then commit it, so "not applied" is
  not what to expect; "applied, by recovery" is likely. The test asserts that the outcome agrees
  with the server, and that "not applied" never comes before the lifetime nor without an abort;
  MG-F-08 records what the server does. Said plainly: recovery can commit an approved change some
  seconds after the person approved it. That is still the reviewed change, under its precondition.
- **P6. The read tool's list of refused operators should be a list of allowed ones.** Plan 7.9
  refuses named operators; 7.12 item 4 worries about operators added in newer servers. A list of
  refusals cannot refuse what it does not know (the next `$function`). MG-U-17 requires unknown
  stages and unknown query or expression operators to be refused (R61).
- **P7. OP_MSG checksums.** 7.11 says refuse checksums "unless verified"; 8.3 (MG-U-16) says
  refuse. The tests refuse any flag in a reply (R51); MG-F-22 checks the server sends none.
- **P8. Field order changes drawn as nothing.** The owner's mock's difference walk lists fields
  by name, so the same fields in another order, or list items matched by `sku` that swap places,
  draw as no change, though the bytes differ and the change goes through. The tests require an
  "order" line (R15b). An undo of an `unset` cannot put the field back where it was (MongoDB
  appends it); the undo must say so (MG-U-28, A14).
- **P9. Values Extended JSON cannot show apart.** NaN payloads and a decimal's invalid
  representations are "lossy" in the specification: two byte strings, one text. MG-U-05 requires
  the page to draw them differently (R17); what the agent is told (read, status) is unspecified
  and still collapses them. Recommendation: refuse to change a document holding such a value, or
  give the bits. Also: a stored embedded document `{"$numberInt": "5"}` (keys starting with `$`
  are legal since MongoDB 5.0) has exactly the Canonical Extended JSON of int32 5; the read
  tool's answer cannot show them apart. Recommendation (owner decision, not tested): mark or
  refuse documents whose keys collide with wrapper names in read answers.
- **P10. Degenerate BSON.** Plan 7.5 does not say. The corpus calls arrays with keys out of order
  and unsorted regex options "degenerate" and lets drivers read them. The tests refuse them at
  read (R-dB), so no two byte strings ever draw the same.
- **P11. Depth.** "Depth at most 100" does not say whether the top-level document counts. The
  tests count it as level 1 (R4); MG-F-20 records what the server stores.
- **P12. role-members has no MongoDB meaning Chopmark can check.** Another user granted the
  `chopmark_writer` role holds Chopmark's write privileges; Chopmark's accounts cannot list users
  (that needs viewUser in admin). Open question for the owner: run init's standing check as the
  owner, or state the risk.
- **P13. A cross-check the plan does not make.** Plan 7.4 takes the server's after image as it
  comes. The tests add R11 (`confirm`): the after image must differ from the before only where
  the agent asked, with exactly the asked bytes. It costs nothing and makes "what you approve is
  what was asked" explicit. The builder may push back to T3.
- **P14. The plan does not say** which binary subtypes the agent may give (tests: 00 and 04 only,
  a 04 of 16 bytes), whether non-finite numbers may be given (tests: no), whether stored empty
  field names or an array `_id` may be changed (tests: no), what `limit: 0` means in read (tests:
  refused; to MongoDB it means no limit), or whether a password is SASLprep'd (tests: prepared as
  RFC 4013 or refused, R44).
- **P15. Collection naming.** Plan 7.9 does not say whether read takes "shop.orders" or
  "orders". The tests use both, as the rows family takes "app.customers" and "customers".
- **P16. The BSON corpus is not Apache-2.0.** The brief said it is; the specifications
  repository is CC BY-NC-SA 3.0 US. Not put in the repository (TESTCASES.md).

## R. The Rust interface (names in `tests_kit.rs` section 1, `tests_wire.rs` and `tests_mongo_checks.rs` top sections)

Signatures are what the tests call; a builder who chose others changes those sections only.

- **R1.** `bson::read(bytes: &[u8], max_bytes: usize) -> Result<bson::Document, E>` with
  `E: Display`. Checks plan 7.5's rules and keeps the bytes. Refuses: lengths that disagree, a
  missing terminator, text that is not UTF-8 (values, keys, regex, symbol, JavaScript, DBPointer,
  code with scope), unknown type codes, booleans other than 0 and 1, an old binary whose inner
  length disagrees, two keys of one name at any level (arrays too), depth over 100, more than
  `max_bytes`, degenerate arrays and unsorted regex options (R-dB).
- **R2.** `Document::as_bytes(&self) -> &[u8]`: the bytes read. **R3.** `Document::encode(&self)
  -> Vec<u8>`: written again from the parsed elements; equal to the input for every document
  read (no normalising: -0.0, NaN payloads, decimal encodings, old binary, field order).
- **R4.** Depth: the top-level document is level 1; each embedded document or array adds one;
  100 is read, 101 refused.
- **R5.** `Document::changeable(&self) -> Result<(), String>`: plan 7.1, at any depth. Types
  allowed: double, string, document, array, binary (not subtype 6), ObjectId, bool, date, null,
  int32, int64, decimal128. Field names: not empty, not starting with `$`, without `.`. An `_id`
  that is an array is refused. Err names the path as the page writes it (`o.deep[0].r`).
- **R6.** `ejson::canonical(&Document) -> String`: Canonical Extended JSON v2, no white space,
  keys in document order, strings escaped as `canonical::write_string` (quote, backslash, control
  characters; nothing else). Doubles as the corpus writes them (`1.0`, `-0.0`,
  `1.2345678921232E+18`, `NaN`, `Infinity`); binary `{"$binary":{"base64":…,"subType":"0x"}}` with
  two lowercase hex digits, base64 first; timestamp `{"$timestamp":{"t":n,"i":n}}` with numbers;
  an old binary (02) shows its inner data only (as the corpus).
- **R7.** `ejson::id_text(&Document) -> Option<String>`: the `_id` value's Canonical Extended JSON.
- **R8.** `ejson::from_agent(text: &str, max_bytes: usize) -> Result<Vec<u8>, String>`: a document
  the agent gives, as text (P1), to BSON. R8a: a bare JSON number is refused with plan 7.4's
  sentence and the path (`items[0].qty`). R8b: binary subtypes 00 and 04 only; 04 is 16 bytes;
  base64 canonical. R8c: NaN and infinities refused. R8d: `$numberInt` and `$numberLong` in their
  one canonical text only; `$numberDecimal` keeps its exponent; `$date` canonical only. R8e:
  duplicate keys refused ("twice", "more than once" or "duplicate"). R8f: an empty key's refusal
  says "empty". Depth and size as R1 and R4.
- **R9.** `change::parse_proposal(text: &str, max_rows: u64) -> Result<DocProposal, Refusal>`;
  `DocProposal { database, collection, reason, action, operations: Vec<DocOperation> }`;
  `DocOperation::{id_text() -> Option<String>, set_paths() -> Vec<String>, unset_paths() ->
  Vec<String>, insert_bytes() -> Option<&[u8]>}`. The collection splits at its first dot. R9a:
  the rows family's sentences, with "documents": "A change may touch at most 200 documents; this
  one has 201 operations. Split it into smaller changes."; the reason's two sentences unchanged.
  R9b: "Every operation of one change must be the same action: operation 1 is an update and
  operation 2 is an insert. Propose them as separate changes." R9c: "Operation n mixes the forms…".
- **R10.** `change::apply(before: &[u8], op: &DocOperation) -> Result<Vec<u8>, String>`: as MongoDB
  documents `$set` and `$unset`: an existing field keeps its place, new fields go at the end of
  their document in lexicographic order of their names, missing parents are made, an unset of a
  missing field does nothing; a path through a value that is not a document, or through an array,
  is refused naming where it stops. MG-F-03 checks the order on the server.
- **R11.** `change::confirm(before, op, after) -> Result<(), String>`: P13.
- **R12.** `change::with_new_id(insert: &[u8], oid: [u8; 12]) -> Vec<u8>`: `_id` first when absent.
- **R13.** `change::check_images(n, id_text, before, after) -> Result<(), Refusal>`: refuses
  equal images with "operation n changes nothing in the document with _id <id text>" (plan 7.2,
  row 10; the first letter's case is free).
- **R14.** `change::undo_arguments(&Change) -> Result<String, Refusal>`: the undo's propose
  arguments as JSON text, from the record alone.
- **R15.** `view::field_changes(&Document, &Document) -> Vec<FieldChange>`; `FieldChange { path,
  state (State::word() -> "added" | "removed" | "changed" | "order"), type_before:
  Option<&'static str>, type_after, before: Option<String>, after }`. Paths: `a.b`, `items[1].qty`.
  The walk is the owner's mock's (keys of the before in order, then keys only in the after; lists
  by `_id`, `id`, `sku`, `key`, `code`, `name` when every item of both has the field, else by
  position, else common start then removed then added), with "the same" meaning the same bytes.
  **R15b:** where the fields both sides share are in another order, one line `{path: <the
  document's path, "" at the top>, state: "order", before: "a, b", after: "b, a"}`; for a list
  matched by an identifying field, the identifying values, drawn, joined with ", ".
- **R16.** Type words: the owner's mock (`string`, `int32`, `double`, `decimal128`, `bool`,
  `date`, `objectId`, `null`, `array`, `object`) and `int64`, `binary`, `regex`, `javascript`,
  `timestamp`, `minKey`, `maxKey`, `undefined`, `dbPointer`, `symbol`, `javascriptWithScope`.
- **R17.** Drawn values: a string as JSON (`"100"`); int32, int64, double, decimal128 as the text
  inside their canonical wrapper (`100`, `-0.0`, `1.00`), with the type word beside it (so the
  plan's "was int32 100, becomes string "100"" holds); everything else as its Canonical Extended
  JSON; a NaN whose bits are not 0x7FF8000000000000 starts with "NaN" and differs from plain NaN;
  so does a decimal's invalid representation.
- **R18.** `view::unchanged_count`: values (leaves) that stay, `_id` not counted.
- **R19.** `view::document_view(&Change) -> Result<DocumentsView, String>`; `layout()` is "table"
  when the change is an update of at least two documents that all change the same set of paths,
  else "cards". **R20.** `title()`: "Update 1 document in shop.orders", "Insert … into …",
  "Delete … from …". **R20b.** A record whose images are not base64 or not BSON: Err, no panic.
- **R21.** `view::flags(&Change) -> Vec<DocFlag>`; `DocFlag { document, path, kind, on, sentence }`,
  kinds "type", "lookalike", "unseen", "mixed", "unchecked", `on` "name" or "value". The type
  flag's sentence holds "was int32 100, becomes string "100""; none to or from null. The look-alike
  sentence names the alphabet ("Cyrillic") and, with a sibling of the plain name, "already has
  contact.email". **R21b:** "looks like" = equal after Unicode NFC and after mapping Cyrillic and
  Greek look-alike letters to Latin. The delete note: "MongoDB keeps no record of which documents
  point at these, so Chopmark cannot tell whether anything still refers to them".
- **R22.** `view::agent_documents(&Change) -> serde_json::Value`: `[{id, changed: [{path,
  type_before?, type_after?, before?, after?}], unchanged_count}]`, values as strings of
  Canonical Extended JSON, a missing side's value and type omitted (P2).
- **R23.** `document_pane::document_pane(&Change, &detail::DetailContext) -> (String, String)`.
  Words: plan 7.10's; "Passphrase to write N document(s)"; "Approve N document(s)"; the fold line
  "N other values in this document stay as they are." in a `<details>` with "Show them"; "Filled
  in by Chopmark" and "new ObjectId, made when proposed" for an insert whose `asked` has no
  `_id`; the parent of a path in its own element (`<span …>shipping</span>.carrier`).
- **R24, R25.** A format-2 record: `format: 2`, `engine: "mongodb"`, `table: {schema: <database>,
  name: <collection>}`, `database` as plan 3.1 (databaseOid "", systemIdentifier the replica set
  name), `operations: []` (the field is rows-typed; the agent's operation of each document is in
  `asked`, which is digested), `documents: [{id, before?, after?, asked}]` with `id` a string of
  Canonical Extended JSON, `before` and `after` standard base64 of the exact bytes (absent, not
  null), `asked` a string: the JSON text of the operation as the agent gave it.
- **R26.** The store's summary of a waiting document change counts its document flags (the
  Inbox's count).
- **R40 to R46.** `scram::client_first(user, nonce) -> String` ("n,,n=<name escaped =3D, =2C>,r=…");
  `scram::client_final(password, client_first_bare, server_first) -> Result<(String, [u8; 32]),
  String>` (the message and the ServerSignature expected); `scram::verify_server_final(text,
  &expected)` accepts exactly `v=<base64 of 32 bytes>`; `scram::choose(&[String]) ->
  Result<&'static str, String>` gives "SCRAM-SHA-256" or refuses; `scram::new_nonce()` at least 24
  printable characters without ","; fewer than 4096 iterations refused naming the number, before
  any proof (as Postgres's `LEAST_SCRAM_ITERATIONS`). **R44:** the password is SASLprep'd (RFC
  4013) or refused with a sentence; never used unprepared.
- **R50 to R52.** `opmsg::encode(request_id, body) -> Vec<u8>` (flags 0, one body section);
  `opmsg::frame_length(&[u8; 16], budget) -> Result<usize, String>` (refuses lengths over the
  budget, negative, below 21, and op codes other than 2013, from the header alone);
  `opmsg::decode_reply(frame, request_id, budget) -> Result<Vec<u8>, String>` (the body's bytes;
  refuses another responseTo, any flag bit, a document sequence, kinds other than 0, a second
  body, trailing bytes, a body that is not BSON). **R51:** any flag in a reply is refused (P7).
- **R60.** `read::check_request(text, database, chosen: &[String], read_max_rows) ->
  Result<ReadPlan, Refusal>`; `ReadPlan::command(max_time_ms) -> Vec<u8>` (BSON with one
  top-level `maxTimeMS`, int32 or int64, and `$db` the install's database). Read filters take
  bare numbers (a query compares numbers across types). **R61:** stages, query operators and
  expression operators by an allowed list (P6). **R62:** `limit: 0` refused; a limit over
  readMaxRows held to it, not refused.
- **R63 to R65.** `catalog::check_marker(entry, indexes) -> Result<(), String>`;
  `catalog::shape(entry, indexes) -> serde_json::Value`; `catalog::shape_difference(reviewed, now)
  -> Option<String>` naming "validator" (or "validat…"), "index", "collection" (made again),
  "view"; `roles::Expected::writer(database, role, &[(collection, actions)])`,
  `roles::Expected::reader(database, role, &[collection])`, `roles::check(reply, &Expected)`.
  The replies are hand-made from the manual's shapes until MG-L-15 and MG-F-12 record real ones.

## A. What the agent, the person and the database see

- **A1. Connection strings.** `mongodb://user:password@host:port/<database>?authSource=admin`,
  one host. Unencrypted only to this machine (plan 7.2, row 17); another machine needs
  `tls=true` (with `tlsCAFile` when the authority is not the system's), checked in full.
  Refused before connecting, naming the option, with "made no connection", "before connecting" or
  "Nothing was changed": `mongodb+srv://`, several hosts, `authMechanism` other than
  SCRAM-SHA-256, `tlsAllowInvalidCertificates`, `tlsInsecure`, `tlsAllowInvalidHostnames`,
  `readPreference` other than primary. No secret is printed.
- **A2. init.** Postgres's command line: `--tables shop.orders` (database.collection),
  `--actions`, `--role-prefix`, `--replace`, `--apply`. Users `chopmark_reader` and
  `chopmark_writer` in admin, SCRAM-SHA-256 only; roles of the same names in the application
  database, one each, inheriting nothing. A standalone server is refused with the commands that
  make it a one-member replica set (`--replSet`, `rs.initiate`); a mongos with "sharded" or
  "mongos"; a secondary with "primary" or "secondary".
- **A3. config.json.** `version: 2`, `engine: "mongodb"`, `readerUrl` and `writerUrl` in A1's form
  with the account (`authSource=admin`), `database` as plan 3.1, `tables: [{schema: "shop", name:
  "orders", actions, sequences: []}]`.
- **A4. Markers.** `chopmark.applied` and `chopmark.installation` are collections of the
  application database (P3), ordinary, with only the `_id` index. A marker is `{_id: <change id>,
  digest, approver, appliedAt (a date)}`, in that order; the installation `{_id: "only", id,
  createdAt}` (P4).
- **A5. describe.** `{engine: "mongodb", collections: [{collection: "shop.orders", actions:
  {update, insert, delete: {possible, reasons: [sentences]}}, notes?: [...]}], ...}`; reasons
  name capped, time series, view, clustered, encrypted; a TTL index is a note.
- **A6. read.** Arguments `{collection, filter, projection, sort, skip, limit}` or `{collection,
  pipeline}`; the answer `{documents: [Canonical Extended JSON, keys in the document's order],
  truncated}`; top-level keys only Chopmark's (`documents`, `truncated`, `collection`, `count`,
  `note`). A deadline refusal mentions the time.
- **A7. propose.** Arguments `{collection, reason, operations}` as plan 7.4; the answer
  `{change_id, status, review_url, digest, action, engine, collection: "shop.orders", documents:
  [{id, changed, unchanged_count}]}` (R22's form). An insert's `id` is Chopmark's ObjectId.
- **A8. status.** Plan 3.2, with A7's `documents`. **A9. The receipt.** `transaction_id` is "";
  `transaction_time` is the marker's `appliedAt` as ISO 8601 UTC with milliseconds;
  `learned_from` is "commit reply" or "recovery"; the attempt saved before the commit carries
  `lsid` and `txnNumber` (plan 7.6). The page shows no "Transaction" row.
- **A10. Sentences.** Stale: "changed after the agent proposed this"; gone: "no longer exists" or
  "is gone"; "no document with that exact _id"; R13's; "applied by an earlier attempt"; stale
  reasons name the validator or the index; TTL problems say "TTL" or "expire".
- **A11. The page data** (`/changes/<id>.json`): `engine`, `database_identity {database,
  database_oid: "", system_identifier, server_version}`, `documents` as A7.
- **A12. Privileges** are exactly plan 7.8, with `remove` when delete is granted, and
  listCollections on `{db, collection: ""}`.
- **A13. Limits.** The `CHOPMARK_LIMIT_*` variables work on a MongoDB install; a read refused for
  want of a permit says "busy", "at once" or "try again".
- **A14.** The undo of a change that unset a field says, in its page data, that the field order
  will differ.

## H. The test rig

- **H1. No driver.** `helpers/wire.ts` is a small client of the tests' own (OP_MSG and
  SCRAM-SHA-256 over node:net and node:tls), because the tests must send and read exact bytes.
  The npm `mongodb` driver is not needed. If the owner prefers it for anything, it goes behind
  `TestMongo`, pinned exactly and test-only (plan 10.1, item 13), when a server exists.
- **H2. The server helper** follows plan 8.4: `--replSet rs0 --keyFile`, the first user through
  the localhost exception (MG-F-18), `--bind_ip 127.0.0.1`, `--unixSocketPrefix` in the scratch
  folder. A TLS server also gets `--tlsAllowConnectionsWithoutCertificates`, since MongoDB asks
  for client certificates when `--tlsCAFile` is given.
- **H3. "Written once"** is the number of oplog entries of a transaction (`applyOps`) that insert
  the change's marker; a small transaction is one entry. **"Nothing held"** is
  `serverStatus.transactions.currentOpen`. **"Nothing ran"** is the profiler at level 2.
- **H4. The proxy** holds or drops frames by command name; frames on one connection keep their
  order. The fake server runs SCRAM-SHA-256 as a server would, from the password, with one fault
  at a time. Both were run locally tonight against the client (TESTCASES.md, "The red run").
