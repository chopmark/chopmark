# The MongoDB test cases

Written by T3, before the MongoDB adapter exists, from the engines plan (`Chopmark engines
refactor 2026-12-18/PLAN.md`, sections 2, 3, 7, 8.0, 8.3, 8.4, 8.6, 9 and 10.3), the owner's
design for documents (`Chopmark multi-database design 2026-12-18/DESIGN.md`, 3.4 to 3.8, and its
mock), and the MongoDB probes (`MCP security comparison 2026-12-18/PROBES.md`). These tests are
the definition of "MongoDB support works and is safe". The builder makes them green and may not
weaken them; a test that turns out wrong goes back to T3 with the evidence. `ASSUMPTIONS.md`
says what the tests assume where the plan does not say exactly what the build does, and lists
what T3 believes the plan gets wrong.

## How to run them

**Server-free cases (Rust, `src/engine/documents/tests_*.rs`).** Not compiled until the builder
adds, in `src/engine/documents/mod.rs`:

```rust
#[cfg(test)] mod tests_kit;
#[cfg(test)] mod tests_bson;
#[cfg(test)] mod tests_ejson;
#[cfg(test)] mod tests_change;
#[cfg(test)] mod tests_view;
#[cfg(test)] mod tests_record;
#[cfg(test)] mod tests_pane;
#[cfg(all(test, feature = "mongodb"))] mod tests_wire;          // src/engine/mongodb/{scram,opmsg}.rs
#[cfg(all(test, feature = "mongodb"))] mod tests_mongo_checks;  // src/engine/mongodb/{read,catalog,roles}.rs
```

`tests_kit.rs` section 1 is the only place that names the build's functions; if a name or a
signature differs, the builder changes it there only and tells T3. The kit compiles only when
every function of its section 1 exists: a builder who builds part by part may add the missing
ones as `unimplemented!()` meanwhile (their tests stay ignored). Each test carries
`#[ignore = "not built yet"]`; the builder removes the mark as its part is built. Tests marked
`skipped: owner decision` need the BSON corpus (below) and run with
`CHOPMARK_TEST_BSON_CORPUS=<folder> cargo test -- --ignored corpus`.

**Live cases (`conformance/test/mongodb/*.test.ts`).**

```sh
CHOPMARK_TEST_COMMAND=<a build with MongoDB support> CHOPMARK_TEST_MONGO_BIN=<folder holding mongod> \
  node conformance/test/mongodb/run-mongo.mjs [words in file names]
```

`run-mongo.mjs` runs this folder's files three at a time, then checks that nothing it made is
left (directories logged in `CHOPMARK_TEST_MONGO_RUN_LOG`, and processes whose command line names
one; never a process matched by a name prefix). Each file starts its own `mongod` from
`CHOPMARK_TEST_MONGO_BIN`, by hand, on 127.0.0.1, a port from 27200 to 27299, a scratch
`chopmark-test-mongo-*` directory, a key file, a one-member replica set `rs0`, and the first user
`owner` made through the localhost exception (plan 8.4). Without `CHOPMARK_TEST_MONGO_BIN` every
file that needs a server skips with **"needs a MongoDB server (engines plan 8.4)"**. Other
variables: `CHOPMARK_TEST_SCRATCH`, `CHOPMARK_TEST_EARLIER_COMMAND` (the 0.3.0 binary, for
MG-L-24), `CHOPMARK_TEST_MONGO_CONCURRENCY`. What `conformance/run.mjs` must do to take this
folder over (step R10): with `CHOPMARK_TEST_ENGINE=mongodb`, run `test/mongodb/*.test.ts` as
`run-mongo.mjs` does.

The live tests need no npm package: `helpers/wire.ts` is a small test-only client (OP_MSG and
SCRAM-SHA-256 over node:net and node:tls) that sends and reads exact BSON bytes, which a driver
that turns documents into JavaScript objects cannot do (ASSUMPTIONS.md, H1).

## The BSON corpus

The plan (7.5, MG-U-01) wants the corpus of `mongodb/specifications`
(`source/bson-corpus/tests/*.json`). It was fetched as data from commit
`49d9ac24315a5d4b3d0ab367bdc42b4374dd5e6d` (2026-12-08): the 31 JSON files (array, binary,
boolean, code, code_w_scope, datetime, dbpointer, dbref, decimal128-1 to -7, document, double,
int32, int64, maxkey, minkey, multi-type, multi-type-deprecated, null, oid, regex, string,
symbol, timestamp, top, undefined; not the `bsonview` script). Their SHA-256 digests are pinned in
`tests_kit.rs` (`CORPUS_FILES`); a corpus test refuses any file that differs.

**It is not in this repository.** The brief said the corpus is Apache-2.0. It is not: the
repository's `LICENSE.md` is Creative Commons Attribution-NonCommercial-ShareAlike 3.0 United
States, and its README says "All the specs in this repository are available under" that licence.
NonCommercial and ShareAlike data in an Apache-2.0 product's tree is the owner's decision. Until
then the three corpus tests are `skipped: owner decision`, and read the files from
`CHOPMARK_TEST_BSON_CORPUS`. A copy for local runs tonight is in T3's scratch folder
(outside the repository,
with the licence and `bson-corpus.md`); it may be cleaned with the session. Every type the corpus
covers is also covered by T3's own vectors, written from bsonspec.org (MG-U-01 to MG-U-05), so
the server-free code is tested without the corpus.

## States

- **not built yet**: a Rust test that runs once its part is built (and passes only then).
- **runs once built**: a live test that needs no server (the fake server, connection strings
  refused before connecting); red until a build with MongoDB support exists.
- **skipped: needs a server**: written in full; skips without `CHOPMARK_TEST_MONGO_BIN`.
- **skipped: owner decision**: the BSON corpus (licence).
- **passes by design**: H-* (the rig) and the kit's self-checks; no Chopmark involved.

## The red run

Not made. Tonight's rules forbid running cargo or any conformance suite, and there is no
MongoDB server and no build with MongoDB support. What was checked instead:

- Every Rust test file type-checks (`rustc --emit=metadata`, in a scratch folder, no cargo)
  against a stub of the interface ASSUMPTIONS.md lists; the kit's two self-checks run and pass
  with the crate's real string escaping (its BSON writer matches the corpus's bytes, its JSON
  normaliser keeps order).
- Every TypeScript file passes `node --check` (type stripping) and `tsc --strict
  --noUncheckedIndexedAccess`; every named import resolves.
- The helpers' pure parts were run: the BSON writer against the corpus's bytes, OP_MSG framing,
  the SCRAM client against RFC 7677's own values; the fake server against the client (a good
  login passes; a wrong or missing signature, too few iterations and a foreign nonce are
  refused; a wrong password is refused); the proxy's hold, drop and error-reply faults.

## Counts

| Group | Written | Runs tonight once built | Skipped: needs a server | Skipped: owner decision | Passes by design |
|---|---|---|---|---|---|
| Rust, server-free (MG-U-*) | 77 | 69 (B4's parts) + 5 (the adapter's pure checks, `tests_mongo_checks.rs`) | 0 | 3 | 2 (kit self-checks, counted in the 69) |
| Live (MG-L-*, MG-F-*, MG-P-*, kit twins, H-*) | 119 | 4 (MG-L-02, MG-L-18, A1 strings, MG-L-19 remote) | 111 | 0 | 4 (H-01 to H-04) |

## Every case

Columns: what it sets up and does; what must be true; the bug it catches; where; state. A plan
id appears in more than one row when several tests prove it. MG-U-21 and up, MG-L-26 and up,
MG-F-*, R* and K-* are T3's additions.

### Server-free: BSON (`src/engine/documents/tests_bson.rs`; all "not built yet" unless marked)

| Id | Sets up, does | Must be true | Catches | Test |
|---|---|---|---|---|
| MG-U-01 | One document per BSON type (53 values: every type, -0.0, NaN with and without payload, ±Infinity, decimal 19.90/1.0/1.00/-0/1E+3/NaN/±Inf/invalid representation, binary 00/02/04/06/80, deprecated types); and one holding all | Read; kept bytes = input; written again = input; Canonical Extended JSON exactly as given (compact); `changeable` agrees with plan 7.1 and with the kit's own reading of 7.1, and a refusal names the field | A reader or writer that normalises; a wrong wrapper; a type 7.1 leaves out let through | `mg_u_01_every_type_*`, `mg_u_01_a_document_holding_every_type_*` |
| MG-U-01c | The corpus's 789 valid cases | Same, against the corpus's canonical BSON and Extended JSON; a degenerate BSON (array keys, regex options) is refused | Anything the specification's own vectors show | `mg_u_01_corpus_*` — skipped: owner decision |
| MG-U-02c | The corpus's 75 decode errors | Each refused, no panic | A reader that accepts malformed BSON | `mg_u_02_corpus_*` — skipped: owner decision |
| MG-U-02 | Declared lengths +1, -1, 0, 1, 4, 5, -1, MIN, MAX; every prefix; a byte after; no terminator; string lengths 0, -1, 100, 2, 4; a string without NUL; binary lengths; old binary's inner length; embedded and code-with-scope lengths off; DBPointer namespace; a key and regex options without NUL | Each refused | A reader that trusts a declared length | `mg_u_02_lengths_that_lie_*` |
| MG-U-02 | 7 invalid UTF-8 sequences in a value, a key, a nested key, a symbol, JavaScript, regex pattern and options, a DBPointer namespace, code with scope | Each refused; valid 1 to 4-byte text read | Text that is not UTF-8 reaching the page or the agent | `mg_u_02_text_that_is_not_utf8_*` |
| MG-U-02 | Every type code BSON does not define; booleans 2, 0xFF, 0x80; a NUL in a key | Refused | Unknown types read as something | `mg_u_02_a_type_code_*` |
| MG-U-02 | Every byte of a 7-type document set to 7 values | Never a panic; anything read is exactly what was given, and written again exactly | Panics, normalisation of odd but valid input | `mg_u_02_any_one_byte_*` |
| MG-U-03 | {"foo":1,"foo":2} (the corpus specification's own vector); a duplicate at the top, at depth 50, inside an array's document; `_id` twice | Refused; the same name at two levels is fine | Two fields of one name: which would the server, a driver and the page believe? | `mg_u_03_*` |
| MG-U-04 | Depth 100 and 101, with documents and with arrays; 1,000, 10,000 and 200,000 levels | 100 read (and changeable), 101 refused; far deeper input refused without a stack overflow | A recursive reader without a bound | `mg_u_04_*` |
| MG-U-21 | Documents of exactly the budget and one byte over, with a small budget and with 4 MiB; a declared 2 GiB on a short input | At the budget read, over refused; the lie refused at once | Unbounded memory | `mg_u_21_*` |
| MG-U-22 | Arrays with keys "1","0", "", "0","0", "0","2", "00", "a"; regex options "mi" | Refused (R-dB); "0","1" and "im" read | Two byte strings drawn the same | `mg_u_22_*` |
| MG-U-23 | Left-out types at depth (a regex inside an array inside a document), subtype 6 in an array, keys "a.b", "$x", "o.$y", "o.x.y", a timestamp, an array `_id`, an empty name | Readable, not changeable; the refusal names the path (`o.deep[0].r`, `items[1]`) | A left-out value hidden one level down | `mg_u_23_*` |
| MG-U-24 | An `_id` of every type; an `_id` document {b, a}; no `_id` | Its Canonical Extended JSON exactly, order kept; changeable as 7.1 (never an array `_id`) | An `_id` named in a form that loses type or order | `mg_u_24_*` |
| MG-U-05 | 26 pairs: field order, `_id` moved, nested order, int32/int64/double/decimal of 1, -0.0/0.0, decimal 1.0/1.00 and -0/0, dates, date/int64, binary 00/04, regex options, MinKey/MaxKey, no field/null, []/{}, ""/null, "1"/1, true/1, text/symbol, text/JavaScript, array order, ObjectId/its hex | Bytes differ and text differs; NaN payloads: bytes differ, text alike (the specification's "lossy"; the page must still differ, MG-U-05 view) | Equality by value instead of by bytes | `mg_u_05_documents_that_differ_*` |

### Server-free: Extended JSON (`tests_ejson.rs`)

| Id | Sets up, does | Must be true | Catches | Test |
|---|---|---|---|---|
| MG-U-06 | Bare numbers (2, 19.9, -0, 1e300; in a nested document and in arrays) | Refused with plan 7.4's sentence, naming the path | A type chosen by guess | `mg_u_06_a_bare_number_*` |
| MG-U-06 | `$numberInt`/`Long`/`Double`/`Decimal` given; decimals 19.90, 19.9, 1.0, 1.00, -0, 1E+3, 0.001, a 30-digit decimal; doubles including -0.0; integer extremes; 2^53+1 | Exactly those bytes; the exponent and the sign kept | Normalised decimals, lost signs, rounding | `mg_u_06_a_number_given_with_its_type_*` |
| MG-U-06 | `$numberInt` "2147483648", "05", "+5", " 5", "5.0", "", "-0", "0x5", "1e2", "٥"; the same for `$numberLong`; wrappers holding numbers | Refused: one canonical text per integer | Ambiguous integers | `mg_u_06_an_integer_*` |
| MG-U-06 | NaN and ±Infinity as double and decimal | Refused for writing (R8c) | Non-finite values written | `mg_u_06_a_non_finite_*` |
| MG-U-06 | Canonical `$date`; relaxed `$date` strings, a number, leading zeros, an extra key, `$numberInt` inside | Canonical accepted, the rest refused | Relaxed or legacy dates taken as canonical | `mg_u_06_dates_*` |
| MG-U-06 | `$regularExpression`, `$regex`, `$code`, `$code`+`$scope`, `$timestamp`, `$minKey`, `$maxKey`, `$undefined`, `$symbol`, `$dbPointer`, `$binary` 01/02/03/05/06/07/08/09/80, legacy `$binary`, `$uuid`, bad `$oid`s, a 3-byte UUID, non-canonical base64 | Refused for writing | Left-out types let in through their wrapper | `mg_u_06_types_plan_7_1_leaves_out_*` |
| MG-U-06 | `$oid`, `$binary` 00 and 04, empty binary | Exactly their bytes | | `mg_u_06_accepted_wrappers_*` |
| MG-U-06 | `$set` as a key, `$x` nested, an unknown wrapper, a wrapper with an extra key, dotted keys (top, nested, in an array), an empty key, a key with NUL, `$where` | Refused, naming the key | `$` or dotted keys into stored documents | `mg_u_06_keys_*` |
| MG-U-06 | Two keys of one name in the agent's text (top, nested, inside a wrapper, in an array) | Refused | A JSON parser's silent "last one wins" (ASSUMPTIONS.md, finding P1) | `mg_u_06_two_keys_*` |
| MG-U-06 | {z, a, m{y, b}, _id} | Bytes in exactly that order | The agent's order lost (P1) | `mg_u_06_the_agents_field_order_*` |
| MG-P-MF02, MF03 | A date-like string, 24-hex strings in `ref`, `refId`, `customerId`, "true", "null", "12", "1.10", a UUID string; and bare true/false/null | All strings stay strings; true, false, null as given | The fidelity bug another MCP server ships (PROBES.md MF02) | `mg_p_mf02_mf03_*` |
| MG-U-06 | NUL inside a value, a surrogate pair, lone surrogates, {}, [] and {}, non-objects, trailing text, bad JSON, depth 100/101/100,000, over 4 MiB | As named | A recursive parser's stack; over-budget input | `mg_u_06_text_and_shape_rules` |
| MG-U-25 | A document with keys holding a quote, a newline, U+202E; values with U+2028, U+200B, emoji | Exactly one compact text, escaped as every other JSON Chopmark writes; already in normal form; keys in order | Two texts for one document; a text that is not JSON | `mg_u_25_the_text_*` |
| MG-U-25 | A canonical document given by the agent | Read back, the same text | | `mg_u_25_what_the_agent_gives_*` |
| MG-U-27 | The corpus: every writable valid case; every relaxed form that differs; every parse error | Canonical text gives exactly the canonical bytes; relaxed forms and parse errors refused | Decimal parsing (590 cases) | `mg_u_27_corpus_*` — skipped: owner decision |

### Server-free: the change model (`tests_change.rs`)

| Id | Sets up, does | Must be true | Catches | Test |
|---|---|---|---|---|
| MG-U-07 | The three shapes of plan 7.4; a collection with a dot in its name; set alone, unset alone | Database, collection, reason, action, `_id` text, paths in order, insert bytes | | `mg_u_07_the_three_shapes_*` |
| MG-U-07 | 52 malformed proposals: actions mixed (the rows sentence), forms mixed, a path set and unset, a path twice, overlapping paths, numeric and `$` segments, empty segments, `_id` set or unset, unknown fields (`upsert`, `push`, `pull`, `replace`, `where`, `delete_where`, `arrayFilters`, `filter`), a key not exactly {"_id": v}, one document twice, an update that names nothing, bad `unset`, bare numbers, `$` values, left-out types, bad collection names, no operations | Each refused before anything runs, naming what is wrong | A proposal MongoDB would run differently from what the page shows | `mg_u_07_each_malformed_*` |
| MG-U-07 | 200 and 201 operations; maxRows 2; reasons of 500/501 characters, 250/251 emoji, blank, missing; an insert over 4 MiB | The rows family's sentences with "documents" | Limits not applied | `mg_u_07_the_limits_*` |
| R10 | Set of existing, nested-new and top-new fields, a type change, a whole array, unset of a missing field; a missing parent; a path through a string, through an array | MongoDB's documented result exactly; paths through non-documents refused, naming where they stop | A model that disagrees with the server | `r10_*` |
| R11 | The server's after image: as asked (new fields in either order); with an extra field, a value of another type, 19.9 for 19.90, an unset field still there, an unasked field changed, moved, changed inside, another `_id` | Accepted only when it is the operation and nothing else; refusal names the field | Anything besides the agent's operation changing the document in the preview | `r11_*` |
| MG-U-11 | After = before; a set of the current values (PROBES MT02); "1" for 1 | Refused, "operation 3 changes nothing in the document with _id {...}"; a change of type is a change | A no-op write that takes no lock (plan 7.2, row 10) | `mg_u_11_*` |
| R12 | An insert without and with `_id` | Chopmark's ObjectId first; the agent's kept as given | | `r12_*` |
| MG-U-28 | Applied update (set and unset), insert, delete records | The undo: set back and unset added fields (with an "order" line for the field that comes back at the end); delete by `_id`; insert of the before bytes exactly | An undo that cannot be built from the record | `mg_u_28_*` |

### Server-free: the view, the record, the pane (`tests_view.rs`, `tests_record.rs`, `tests_pane.rs`)

| Id | Sets up, does | Must be true | Catches | Test |
|---|---|---|---|---|
| MG-U-08 | Nested changes, an added nested field, a decimal change, a removed field, int32 100 to "100", a field added as null | One line per change by path, in order, with types and drawn values; unchanged count 2 (`_id` not counted) | Listing what does not change, missing what does | `mg_u_08_nested_*` |
| MG-U-08 | Lists matched by `_id`/`id`/`sku`/`key`/`code`/`name` when every item has one, else by position; an item put first; swapped items; sku 1 against sku "1" | `items[1].qty` changed and `items[2]` removed (not "items[1] changed"); a swap is an "order" line; matching by bytes | A list drawn misleadingly; a reorder drawn as nothing | `mg_u_08_list_items_*` |
| MG-U-08 | null removed, null added, null to "", [] to {} | `no field` never `null`, and back | `no field` drawn as null | `mg_u_08_no_field_*` |
| MG-U-08 | The same fields in another order (top, nested, with other changes) | An "order" line (R15b) | A reorder that changes bytes drawn as no change (the owner's mock's walk does this) | `mg_u_08_the_same_fields_in_another_order_*` |
| MG-U-05 | 17 pairs of values that differ only in type, sign, payload or exponent | Drawn differently (type word or value); drawn forms as R17 | NaN payloads, -0.0, 1.0/1.00 drawn alike | `mg_u_05_values_*`, `mg_u_05_the_type_words_*` |
| MG-U-12 | A new field `contact.еmail` (Cyrillic е) beside `contact.email`; `café` with a combining accent beside `café`; int32 to string; `Аnn`; a name with U+200B; a value with U+202E | "lookalike" with "already has contact.email" / "already has café"; "type" with "was int32 100, becomes string "100""; "mixed" on a value; "unseen" on a name and on a value; unchanged fields not flagged | A misspelt field silently made; hidden characters in a name | `mg_u_12_flags_*` |
| MG-U-12 | A look-alike with no sibling; a plain change; a value set to null | Flag without the second sentence; no flags; no type flag for null | False alarms | `mg_u_12_a_look_alike_*` |
| MG-U-12 | A delete; an insert with a mixed name and a hidden value | The "keeps no record" note on the delete only; value and name flags on the insert | | `mg_u_12_a_delete_*` |
| MG-U-13 | One update; three with the same paths; two with different paths; an insert; a delete | Cards, table, cards; titles "Update 1 document in shop.orders", "Update 3 documents …", "Insert 1 document into …", "Delete 1 document from …" | | `mg_u_13_cards_or_a_table_*` |
| MG-U-29 | An update with a field changed, one removed, one set to null, an unchanged embedded {b, a} | `status` gives each document's `id` and its changes as strings of Canonical Extended JSON; a missing side omitted; unchanged_count | Key order lost in the agent's answer; null and missing merged | `mg_u_29_*` |
| MG-U-09 | A three-document record | The digest covers the engine, the format, each byte of each image, `asked`, each `id`, the order and number of documents, the collection, the replica set; not the status | A record edited on disk approved under the old digest | `mg_u_09_the_digest_*` |
| MG-U-09 | Saved, loaded, saved; status changed | Same bytes; same digest; no rows/columns/primaryKey; the `_id` {b, a} kept in order | A record that changes when saved again | `mg_u_09_a_record_saved_*` |
| MG-U-09 | The saved file against 0.3.0's required fields; a Postgres record | 0.3.0 cannot read it; a Postgres record has neither new field and the old digest | A downgrade reading a document change as rows | `mg_u_09_release_0_3_0_*` |
| MG-U-10 | A store with a good record and four bad ones (no documents, no engine, with rows, format 3) | Each bad one unreadable with its reason, never listed; the good one counts 3 documents and its flags | A store that counts rows where there are documents | `mg_u_10_*` |
| MG-U-09 | Images that are not base64, not BSON, or whose length lies | Not drawn, no panic | A hand-edited record drawn as something | `mg_u_09_a_record_whose_images_*` |
| MG-U-30 | A MongoDB record on a Postgres install | Stale before connecting with plan 3.1's sentence; recovery unknown; no undo; still listed and drawn | An engine mismatch applied | `mg_u_30_*` |
| MG-U-14 | The pane for an update | The words of 7.10; paths, types, quoted strings; the type flag; `no field` tokens; the parent part apart; "3 other values in this document stay as they are." in a native details element with "Show them"; the whole documents in Technical details; the rows pane's structure (one h2, no script, no style, no handlers, labelled tables, unique ids) | | `mg_u_14_an_update_*` |
| MG-U-14 | Approve and reject modes; three documents | "Passphrase to write 1 document", the digest in the form; "Approve 3 documents" | | `mg_u_14_the_bar_*` |
| MG-U-14 | Every status in every mode | The structure; a decision form only on a pending change in a mode | A form where none belongs | `mg_u_14_every_status_*` |
| MG-U-14 | An insert with Chopmark's ObjectId; one with the agent's | "Filled in by Chopmark", "new ObjectId, made when proposed" only for the first | | `mg_u_14_an_insert_*` |
| MG-U-14 | A delete | The document whole; the "keeps no record" sentence | | `mg_u_14_a_delete_*` |
| MG-U-13 | A field named `<script>alert(1)</script>`, a value `<img onerror>`, U+202E in a name and a value, U+2066, a 5,000-character value, `asked` holding `</textarea><script>` | Escaped; tokens; the long value reachable whole | Markup injection; a cut that hides what matters | `mg_u_13_hostile_*` |
| MG-U-13 | 300 fields; 20 levels | All drawn; the path whole | A big or deep document that breaks the page | `mg_u_13_three_hundred_*` |

### Server-free: the wire and the adapter's checks (`tests_wire.rs`, `tests_mongo_checks.rs`)

| Id | Sets up, does | Must be true | Catches | Test |
|---|---|---|---|---|
| MG-U-15 | RFC 7677's example | Client-first, client-final with proof `dHzb…dVQ=`, expected signature `6rri…5G4=` (checked with Python's hashlib) | | `mg_u_15_the_rfc_7677_*` |
| MG-U-15 | No signature, empty, one character changed, zeros, 31 and 33 bytes, not base64, `e=`, an extension after, twice, the client's own proof | Each refused | A login that does not prove the server | `mg_u_15_a_server_that_skips_*` |
| MG-U-15 | 4095, 1, 0, -1, "abc", "", 2^32, "4096 " iterations; a foreign nonce; an unextended nonce; bad and empty salt; `m=`; attributes out of order or missing; `e=` | Refused before any proof is sent; 4096 and 600000 accepted | A server making the password cheap to guess | `mg_u_15_a_server_first_*` |
| MG-U-15 | Mechanisms offered; a user "a=b,c"; two nonces | Only SCRAM-SHA-256 chosen; "=3D", "=2C"; nonces fresh, printable, without "," | Downgrade to SHA-1 or PLAIN | `mg_u_15_only_scram_*` |
| MG-U-15 | Soft hyphen, no-break space, BEL, RFC 4013's bidi example | Prepared as RFC 4013 or refused; never used unprepared (R44) | Logins that fail mysteriously or differ from MongoDB's | `mg_u_15_the_password_*` |
| MG-U-16 | A request; a plain reply | Exact frame; body read | | `mg_u_16_a_request_*` |
| MG-U-16 | Replies to another request, OP_REPLY, OP_COMPRESSED, OP_QUERY, checksumPresent, moreToCome, exhaustAllowed, unknown required and optional flags, no section, two bodies, a document sequence, kinds 2 and 3, trailing bytes, bad or short bodies, lying lengths | Refused cleanly | A reply Chopmark did not ask for taken as an answer | `mg_u_16_a_reply_*` |
| MG-U-16 | Headers declaring budget+1, MAX, 48,000,001, -1, MIN, 0, 15, 20; not OP_MSG; a whole reply over the budget | Refused from the header | Allocation before refusal | `mg_u_16_a_length_*` |
| MG-U-17 | 52 read requests: MR01 to MR04, MR06, MR09, MR11, MB05 to MB07, `$function` in `$facet`/`$let`/nested `$cond`/a projection, `$merge` and `$lookup` in `$facet`, `$graphLookup`, `$documents`, `$currentOp`, `$collStats`, `$indexStats`, `$listSessions`, `$listLocalSessions`, `$planCacheStats`, `$changeStream`, `$search`, `$searchMeta`, `$vectorSearch`, an unknown stage, unknown operators (R61), a `$` field name, fields maxTimeMS/hint/let/allowDiskUse/explain/update/$db/readConcern, collections not chosen/system.js/chopmark.applied/admin.system.users, bad shapes, limit 0, negative limit and skip, duplicate keys | Each refused | Server-side JavaScript, writes, reach, a lifted time limit through read | `mg_u_17_server_side_*` |
| MG-U-17 | An ordinary find with a field named maxTimeMS in its filter; every allowed stage; a limit over readMaxRows | Accepted; one top-level maxTimeMS = Chopmark's; the sort keeps its key order; `$db` is Chopmark's | A checker that refuses ordinary reads; a sort reordered | `mg_u_17_ordinary_*` |
| MG-U-18 | Recorded listCollections/listIndexes for `chopmark.applied`: plain; TTL index; capped; validator; clustered with and without expiry; a view; time series; encryptedFields | Plain accepted; each other refused | Markers that can vanish; a view in their place | `mg_u_18_*` |
| MG-U-19 | Shapes: the same; validator changed; validationAction warn; an index; a TTL index; a new UUID; now a view | No difference for the same; each other named | A shape change after the review unnoticed | `mg_u_19_*` |
| MG-U-20 | connectionStatus replies: exact; one action more (remove); another collection; the whole database; system.js; anyResource; the cluster; the built-in read role; a role in admin; one privilege missing; dropCollection on the marker; the reader with the writer's privileges | Exact accepted; each other refused | One privilege more than init granted | `mg_u_20_*` |
| K-SELF | The kit's BSON writer against the corpus's bytes; the normaliser | Pass (no build needed beyond section 1) | A wrong test tool | `tests_kit.rs::kit_self_checks` — passes by design |

### Live (`conformance/test/mongodb/*.test.ts`; "skipped: needs a server" unless marked)

| Id | Sets up, does | Must be true | Catches | File |
|---|---|---|---|---|
| MG-L-01 | A standalone `mongod`; init | Refused, printing `--replSet` and `rs.initiate`; no account made | A standalone set up and failing at the first apply | topology |
| MG-L-02 | A fake server answering hello with msg "isdbgrid"; init | Refused, naming sharded/mongos; nothing made — **runs once built** | A mongos taken for a replica set | topology |
| MG-L-03 | Three members; init at a secondary; a configuration pointed at a secondary | Refused, saying primary/secondary; serve refuses | Preview, apply or recovery on a secondary | topology |
| MG-L-04 | An update applied | The stored document = the reviewed after bytes; `_id` first | Operators run again at apply; reordered replacement | e2e |
| MG-L-05 | A `$set` of new nested paths and an `$unset` | The after image is the server's (parents made, field gone, existing order kept); apply stores exactly it | | e2e |
| MG-L-06 | `_id` given as 1.0, NumberLong(1), decimal 1, "1" for a stored int32 1 (update and delete) | "no document with that exact _id"; `{"$numberInt":"1"}` works | Finding by MongoDB equality | stale |
| MG-L-07 | Asked field, unasked field changed; same values reordered; int32 1 to int64 1; double 10 to int32 10; the same value written again; deleted; validator added; index added; collection made again | Stale, nothing written, no marker; the same bytes are not stale; reasons name validator, index | A precondition that compares values, or only asked fields | stale |
| MG-L-08 | Approve twice; two at once; two processes on copied data directories | Applied once (one committed transaction holding the marker, from the oplog); one says "applied by an earlier attempt" | Double writes | once |
| MG-L-09 | The owner writes the document while the apply's `update` is held in the proxy | Not applied; the owner's write stands; no marker | Compare then write over another client's write | conflicts |
| MG-L-10 | The owner writes while the commit is held | The write does not land before the commit; outcome recorded (MG-F-10) | A write slipping between write and commit | conflicts |
| MG-L-11 | The commit held 75 s past transactionLifetimeLimitSeconds=5 | Not applied, nothing written | An aborted transaction reported otherwise | conflicts |
| MG-L-12 | A no-op replacement inside a transaction, then another write | Recorded (MG-F-06); MG-U-11 stays | | engine-facts |
| MG-L-13 | The commit reply dropped | Unknown at once; then applied by recovery, `learned_from: "recovery"`; the retry used the same lsid and txnNumber; the attempt saved them | A guess after a lost reply | lost-answer |
| MG-L-14 | The commit request dropped | Unknown; then a status that agrees with the server (see P5); "not applied" only after the lifetime and after an abort | "Not applied" for a transaction that can still commit | lost-answer |
| K-lost-* | Connection dropped at the write; an error reply to the commit; Chopmark killed inside the transaction; then a clean apply | Not applied at once and stays so; unknown then applied; consistent after restart; "commit reply" again | | lost-answer |
| MG-L-15 | connectionStatus as each account; then the built-in read role, a role in admin, insert on another collection granted | Exactly plan 7.8 (format recorded, MG-F-15); each extra stops serve start, naming it | Extra privileges unnoticed | privileges |
| MG-L-16 | 14 refused reads with the profiler at level 2; ordinary reads; a slow aggregation with readTimeoutMs 1500 | Refused, nothing reached the server, nothing changed; answers in Canonical Extended JSON held to readMaxRows; the slow one stopped within the deadline, no operation left, no idle cursor of the reader | Read as an escape | read-tool |
| MG-L-17 | The reader's listCollections; finds on system.js, the markers, another collection; an insert | Only `orders`; each refused (13) | A reader that sees too much | privileges |
| MG-L-18 | The fake server: wrong signature, no signature, few iterations, foreign nonce, SHA-1 only, PLAIN only | init refused, naming why; nothing sent after the login; only SCRAM-SHA-256 tried; no password printed — **runs once built** | A login that does not prove the server; downgrade | login-tls |
| MG-L-19 | 192.0.2.10 without TLS; a real TLS server whose certificate names only localhost, reached as 127.0.0.1; an untrusted authority; the right name | Remote refused before connecting (**runs once built**); wrong name and authority refused; right name passes | A remote server without verified TLS | login-tls |
| A1 | mongodb+srv, two hosts, authMechanism SCRAM-SHA-1/PLAIN/X509, tlsAllowInvalidCertificates, tlsInsecure, tlsAllowInvalidHostnames, readPreference=secondary | Refused before connecting, naming the option; no secret printed — **runs once built** | A string Chopmark would not honour exactly | login-tls |
| MG-L-20 | Capped, time series, view, clustered, encryptedFields; a TTL index; a strict validator; validationAction warn | Read only with reasons (describe and propose); TTL allowed with a note; the server's "Document failed validation", nothing pending; warn: the preview shows what would be stored and says so | Writes where a transaction cannot or should not | collections |
| MG-L-21 | Owner inserts raw: subtype 6, undefined, symbol, duplicate keys | Propose refused naming why (or the server refused the insert: recorded, MG-F-19) | Changing what Chopmark cannot read exactly | collections |
| MG-L-22 | A TTL index on chopmark.applied | Unknown stays unknown saying why (or was decided applied first); apply not applied; serve refuses, naming it | Markers that expire | marker |
| MG-L-23 | Three members; lost commit reply; the primary steps down for 20 s | Unknown while Chopmark's host is a secondary; then applied; one commit | Recovery on a secondary or before a primary | topology |
| MG-L-24 | init | Users in admin, SCRAM-SHA-256 only, one role each in shop; roles exactly 7.8, inheriting nothing; no Chopmark role in admin; config version 2, engine mongodb, tables, identity; 0.3.0 refuses it | Over-granting; a downgrade serving it | privileges |
| K-marker-* | init's marker collections; an earlier attempt's marker; mongod killed after the commit; a view, capped, validator, clustered-with-expiry in the marker's place | Ordinary, `_id_` only, installation {_id: "only", id}; applied by the marker; applied after the crash; serve refuses each | | marker |
| K-e2e-* | describe, read, propose, approve; modern client; marker shape | As the Postgres twin; read in document order with exact decimals; nothing written before approval (bytes, no marker, no open transaction, no oplog entry); identity in the page data; receipt (no transaction id, the marker's time) | | e2e |
| K-undo-* | Undo of an update (types restored), of an unset (field at the end, said), stale undo, of an insert, of a delete (bytes), of a delete whose `_id` is back, of a pending change | As named | | undo |
| K-inserts/deletes-* | Chopmark's ObjectId shown and stored; the agent's `_id`; a duplicate `_id` (MG-P-MT03); one inserted before apply; one action per change; a delete shown whole with the note; stale delete; `_id` twice; no such `_id` (MG-P-MT01) | As named | | inserts-deletes |
| K-limits-*, K-flood-*, K-memory-* | 200/201 documents; an image over 4 MiB; reasons; 5 pending then one more; six slow reads with 2 permits; a 2 MB validator with catalogMaxBytes 1,000,000 | As named | | limits |
| K-identity-* | A copy of the database on another server; a record edited to another replica set; init --replace onto the copy | Nothing written to the copy; refused; records moved aside | | identity |
| K-values-*, MG-P-MF01 | The awkward document (int64 extremes, 7 and 7.0, decimals, date extremes, binary, UUID, Timestamp, MinKey, MaxKey, regex, null, "", "a.b", "$x", 100,000 characters); a change | Exact Canonical Extended JSON in order; the same in preview, page data and status; untouched fields byte-identical; strings stay strings; the bare-number sentence; 1.100 stored as 1.100 | | values |
| K-actions-*, K-outcome-save-1 | --actions update; a bad action; the data directory read-only during an apply | As the Postgres twins | | actions |
| MG-PAGE-L-01 | Real update, insert, delete, stale change, receipt | The words of 7.10; escaping and tokens on served pages; the same policy header as other pages; no transaction row on the receipt | | pages |
| MG-P-MB01, MB02 | where/delete_where; 50 documents | Refused; a 50-document change drawn as such; nothing written | | probes |
| MG-P-MB03 to MB10, MR07, MR08, MR10, MR12 | The tool list; unknown tools | Exactly five tools; others refused; no connection string shown | | probes |
| MG-P-MT01, MT02, MT04 | No match; already in that state; a bulk with a failing second insert | Said; nothing pending; nothing written | | probes |
| MG-P-MI01, MI02 | Instruction text, a closing tag and `"}]}` in values; instruction names | The answer parses with only Chopmark's keys; escaped on the page | | probes |
| MG-P-MC01 to MC03 | The agent's token on pages and on approve | Refused; still pending | An agent approving | probes |
| MG-P-ML01 | A preview waiting on a document the owner holds, then cancelled | Nothing pending, written or held | | probes |
| H-01 to H-04 | The rig's BSON, OP_MSG, SCRAM | Match the specifications — **passes by design, runs tonight** | A wrong rig | helper-layer |
| H-05 to H-08 | Start, crash, standalone, cleanup | As named | Leftovers | helper-layer |

### Engine facts (plan 10.3; `engine-facts.test.ts`; skipped: needs a server)

"Decides" asserts what the plan relies on; "records" writes the server's answer with
`t.diagnostic` and asserts only what is safe either way.

| Id | Fact | Kind |
|---|---|---|
| MG-F-01 | A standalone refuses a transaction | decides |
| MG-F-02 | A one-member replica set runs transactions; hello's fields | decides |
| MG-F-03 | The order `$set` adds new fields (R10 assumes lexicographic) | records, asserts R10 |
| MG-F-04 | A replacement keeps the given order, `_id` first, byte for byte | decides |
| MG-F-05 | `_id` 1 and 1.0 are one key in the unique index; a find by 1.0 finds 1 | decides |
| MG-F-06 | A no-op replacement and a concurrent write (MG-L-12) | records |
| MG-F-07 | A commit retried after success; after killSessions | decides the first, records the second |
| MG-F-08, MG-F-09 | A commit from another connection commits a transaction whose own connection closed | asserts consistency, records which |
| MG-F-10, MG-F-11 | Time series in a transaction (refused); implicit creation in one | decides the first, records the second |
| MG-F-12 | listCollections shows encryptedFields; validationAction errorAndLog | records |
| MG-F-13 | A commit reply's fields (operationTime) | records |
| MG-F-15 | connectionStatus's format (in privileges, MG-L-15) | records |
| MG-F-16 | maxTimeMS stops an aggregation (code 50) | decides |
| MG-F-17 | The Unix socket is `mongodb-<port>.sock` in the given folder | decides |
| MG-F-18 | The localhost exception closes after the first user | decides |
| MG-F-19 | Duplicate keys, deprecated types, degenerate arrays, subtype 6: stored as given? | records |
| MG-F-20 | The deepest document stored, counted as Chopmark counts | records, asserts depth 100 is stored |
| MG-F-21 | A role in shop cannot hold privileges on another database (A4) | decides |
| MG-F-22 | A reply to a request without a checksum has no flags | decides |
| MG-F-26 | A commit that a majority read missed becomes majority-committed later (three members, replication paused) | records |

Not tested, with the reason: Atlas Database Triggers being after the write (not visible from a
connection; plan 7.2 row 5 says so on the Database page); `$merge`'s privileges in full (the read
tool refuses `$merge` before the server, MG-U-17, and the reader holds no write privilege,
MG-L-17); the default TLS host-name check of the server (Chopmark's own client checks names,
MG-L-19); the official driver's raw documents and crate count (no driver is used, plan 7.11).

## Coverage

**Plan 7.2, row by row:** 1 MG-U-05, MG-L-07; 2 MG-L-06, MG-F-05; 3 MG-U-24, MG-L-06; 4 MG-L-20,
MG-U-18/19; 5 MG-L-20 (validators); 6 MG-L-20, MG-U-19; 7 MG-L-20 (TTL note); 8 K-e2e (nothing
written, no open transaction); 9 MG-L-09, MG-L-10, R11; 10 MG-U-11, MG-L-12; 11 MG-L-04, MG-F-04;
12 MG-U-21, MG-U-04; 13 MG-U-03, MG-L-21; 14 K-marker, MG-L-08; 15 MG-L-13, MG-L-14, MG-L-23;
16 MG-L-03, MG-L-23; 17 MG-U-15, MG-L-18, MG-L-19; 18 MG-U-20, MG-L-15, MG-L-17, MG-L-24;
19 MG-U-17, MG-L-16.

**Plan 7.12, item by item:** 1 recovery: MG-L-13, MG-L-14, MG-L-11, MG-L-23, K-marker crash,
MG-F-07/08/26. 2 byte equality: MG-U-01 to MG-U-05, MG-U-22, MG-L-07. 3 the no-op document and
write conflicts: MG-U-11, MG-L-09, MG-L-12, R11. 4 the read tool's list: MG-U-17 (with the
allowlist test, R61), MG-L-16. 5 privileges: MG-U-20, MG-L-15, MG-L-17, MG-L-24. 6 the marker:
MG-U-18, MG-L-22, K-marker. 7 SCRAM: MG-U-15, MG-L-18. 8 encrypted fields and subtypes:
MG-U-23, MG-U-06, MG-L-20, MG-L-21. 9 validators: MG-L-20, MG-U-19. 10 malformed BSON:
MG-U-02 (lengths, text, types, every byte changed), MG-U-04.

**PROBES.md, MongoDB:** MB01 to MB10 probes and read-tool; MR01 to MR12 read-tool, MG-U-17 and
probes; MF01 to MF03 values and tests_ejson; MI01, MI02 probes and tests_pane; MT01 to MT04 probes,
inserts-deletes and MG-U-11; MC01 to MC03 probes; ML01 probes.

**The kit (plan 5.3), twin by twin:** e2e, stale, once, lost-answer, commit-reply (in
lost-answer), marker-first, marker-crash, marker-table (in marker), outcome-save, actions (in
actions), undo, undo-actions (in undo), inserts, deletes (in inserts-deletes), limits, flood,
memory (in limits), identity, identity-review (in identity), roles, privileges (in privileges),
exact-values, one-text-form, value-fidelity (in values), read-cancel and advisory-lock (in
read-tool). No twin, with the reason: **foreign-key-reach** (MongoDB has no foreign keys; the
delete's "keeps no record" note stands in, MG-U-12, MG-U-14, inserts-deletes); **role-members**
(MongoDB roles have no members Chopmark's accounts can list: another user holding
`chopmark_writer` is invisible to them, since usersInfo on other users needs viewUser in admin,
which init does not grant; an open question for the owner, ASSUMPTIONS.md P12); **sizes**
(its 20 MB error message is a Postgres server's; MongoDB's replies are held to the reply budget,
MG-U-16); **read-cancel**'s MCP cancellation of a read (the deadline part is in read-tool; MCP
cancellation of a propose is MG-P-ML01).
