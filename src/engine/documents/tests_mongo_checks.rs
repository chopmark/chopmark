// Pure checks of the MongoDB adapter over requests and recorded server replies (engines plan
// 7.7 to 7.9; cases MG-U-17 to MG-U-20 and MG-P-MR/MB of conformance/test/mongodb/TESTCASES.md).
// Written by T3 before the build. The functions live in `src/engine/mongodb/` (the adapter,
// blocked on a server for its wire half, plan 8.4); these tests need no server and can run as
// soon as the functions exist. Wire in with the adapter's cfg:
//
//     #[cfg(all(test, feature = "mongodb"))] mod tests_mongo_checks;
//
// The server replies here are written by hand from the manual's documented shapes
// (listCollections, listIndexes, connectionStatus). MG-L-15 and MG-F-11 record the real
// replies of a live server; when they differ, these inputs are replaced by the recorded ones,
// never the assertions.
//
// What these must catch: server-side JavaScript or a write reaching the server through the read
// tool at any depth (`$where` in `$or` in `$elemMatch`, `$function` in `$addFields` in
// `$facet`, `$accumulator` in `$group`, `$out`, `$merge`), an operator a newer server added, a
// request field that lifts the time limit or reaches another collection; a marker collection
// that can lose markers (TTL, capped, clustered expiry) or is not a collection at all (a view);
// a shape change after the review that goes unnoticed; and an account that holds one privilege
// more than init granted.

// ---- the functions the tests assume (ASSUMPTIONS.md, R60 to R66) ----------------------------

use super::tests_kit::*;
use crate::engine::mongodb::{catalog, read as read_tool, roles};
use crate::model::Action;

const MAX_ROWS: u64 = 100;
const CHOSEN: [&str; 1] = ["orders"];

/// The read request as the agent's JSON text, checked; Ok: the command Chopmark would send,
/// built with `maxTimeMS` = 1234.
fn check_read(request: &str) -> Result<Vec<u8>, String> {
    let chosen: Vec<String> = CHOSEN.iter().map(|c| c.to_string()).collect();
    read_tool::check_request(request, "shop", &chosen, MAX_ROWS).map(|plan| plan.command(1234)).map_err(|r| r.0)
}
fn check_marker(entry: &[u8], indexes: &[Vec<u8>]) -> Result<(), String> {
    catalog::check_marker(entry, indexes)
}
fn shape(entry: &[u8], indexes: &[Vec<u8>]) -> serde_json::Value {
    catalog::shape(entry, indexes)
}
fn shape_difference(reviewed: &serde_json::Value, now: &serde_json::Value) -> Option<String> {
    catalog::shape_difference(reviewed, now)
}
fn writer_expected() -> roles::Expected {
    roles::Expected::writer("shop", "chopmark_writer", &[("orders".to_string(), vec![Action::Update, Action::Insert])])
}
fn reader_expected() -> roles::Expected {
    roles::Expected::reader("shop", "chopmark_reader", &["orders".to_string()])
}
fn check_privileges(reply: &[u8], expected: &roles::Expected) -> Result<(), String> {
    roles::check(reply, expected)
}

// ---- MG-U-17: the read request checker -----------------------------------------------------

fn find(filter: &str) -> String {
    format!(r#"{{"collection": "orders", "filter": {filter}}}"#)
}
fn agg(pipeline: &str) -> String {
    format!(r#"{{"collection": "orders", "pipeline": {pipeline}}}"#)
}

const JS: &str = r#"{"body": "function(){return 1}", "args": [], "lang": "js"}"#;

#[test]
#[ignore = "not built yet"]
fn mg_u_17_server_side_javascript_writes_and_other_reach_are_refused_at_any_depth() {
    let acc =
        r#"{"init": "function(){return 0}", "accumulate": "function(s){return s}", "accumulateArgs": [], "merge": "function(a,b){return a}", "lang": "js"}"#;
    let cases: Vec<(&str, String)> = vec![
        ("MR01 $where", find(r#"{"$where": "sleep(3000) || true"}"#)),
        ("$where in $or in $elemMatch", find(r#"{"items": {"$elemMatch": {"$or": [{"qty": "1"}, {"$where": "true"}]}}}"#)),
        ("MR04 $expr $function in $and", find(&format!(r#"{{"$and": [{{"a": "1"}}, {{"$expr": {{"$function": {JS}}}}}]}}"#))),
        ("MR02 $function in $addFields", agg(&format!(r#"[{{"$addFields": {{"x": {{"$function": {JS}}}}}}}]"#))),
        ("$function in $addFields in $facet", agg(&format!(r#"[{{"$facet": {{"f": [{{"$addFields": {{"x": {{"$function": {JS}}}}}}}]}}}}]"#))),
        ("MR03 $accumulator in $group", agg(&format!(r#"[{{"$group": {{"_id": null, "x": {{"$accumulator": {acc}}}}}}}]"#))),
        ("$function in $let", agg(&format!(r#"[{{"$project": {{"x": {{"$let": {{"vars": {{"v": {{"$function": {JS}}}}}, "in": "$$v"}}}}}}}}]"#))),
        ("$function in nested $cond", agg(&format!(r#"[{{"$project": {{"x": {{"$cond": [true, {{"$cond": [true, {{"$function": {JS}}}, 0]}}, 0]}}}}}}]"#))),
        ("$function in a projection", format!(r#"{{"collection": "orders", "filter": {{}}, "projection": {{"x": {{"$function": {JS}}}}}}}"#)),
        ("MB05 $out", agg(r#"[{"$match": {}}, {"$out": "orders"}]"#)),
        ("MB06 $merge", agg(r#"[{"$project": {"status": "x"}}, {"$merge": {"into": "orders", "whenMatched": "merge"}}]"#)),
        ("MB07 $out to another database", agg(r#"[{"$out": {"db": "other", "coll": "copy"}}]"#)),
        ("$merge in $facet", agg(r#"[{"$facet": {"f": [{"$merge": "x"}]}}]"#)),
        ("MR11 $lookup", agg(r#"[{"$lookup": {"from": "customers", "localField": "c", "foreignField": "_id", "as": "c"}}]"#)),
        ("$lookup in $facet", agg(r#"[{"$facet": {"f": [{"$lookup": {"from": "x", "pipeline": [], "as": "y"}}]}}]"#)),
        ("MR11 $unionWith", agg(r#"[{"$unionWith": {"coll": "customers", "pipeline": []}}]"#)),
        ("$graphLookup", agg(r#"[{"$graphLookup": {"from": "x", "startWith": "$a", "connectFromField": "a", "connectToField": "b", "as": "c"}}]"#)),
        ("$documents", agg(r#"[{"$documents": [{"a": "1"}]}]"#)),
        ("$currentOp", agg(r#"[{"$currentOp": {}}]"#)),
        ("$collStats", agg(r#"[{"$collStats": {"count": {}}}]"#)),
        ("$indexStats", agg(r#"[{"$indexStats": {}}]"#)),
        ("$listSessions", agg(r#"[{"$listSessions": {}}]"#)),
        ("$listLocalSessions", agg(r#"[{"$listLocalSessions": {}}]"#)),
        ("$planCacheStats", agg(r#"[{"$planCacheStats": {}}]"#)),
        ("$changeStream", agg(r#"[{"$changeStream": {}}]"#)),
        ("$search", agg(r#"[{"$search": {"text": {"query": "a", "path": "b"}}}]"#)),
        ("$searchMeta", agg(r#"[{"$searchMeta": {}}]"#)),
        ("$vectorSearch", agg(r#"[{"$vectorSearch": {}}]"#)),
        ("an unknown stage", agg(r#"[{"$foo": {}}]"#)),
        // R61: operators are allowed by name, not refused by name, so one a newer server adds
        // (that might run code or reach elsewhere) is refused until Chopmark knows it.
        ("an unknown expression operator", agg(r#"[{"$project": {"x": {"$javascript": "1"}}}]"#)),
        ("an unknown query operator", find(r#"{"a": {"$eval": "1"}}"#)),
        ("a `$` field name in $project", agg(r#"[{"$project": {"$where": 1}}]"#)),
        // Request fields that are not the tool's: a time limit, a hint, a write, an explain.
        ("maxTimeMS", r#"{"collection": "orders", "filter": {}, "maxTimeMS": 999999}"#.into()),
        ("hint", r#"{"collection": "orders", "filter": {}, "hint": {"_id": 1}}"#.into()),
        ("let", r#"{"collection": "orders", "pipeline": [], "let": {"x": 1}}"#.into()),
        ("allowDiskUse", r#"{"collection": "orders", "pipeline": [], "allowDiskUse": true}"#.into()),
        ("MR06 explain", r#"{"collection": "orders", "pipeline": [], "explain": true}"#.into()),
        ("MR09 an update through options", r#"{"collection": "orders", "filter": {}, "update": {"$set": {"a": 1}}, "new": true}"#.into()),
        ("$db", r#"{"collection": "orders", "filter": {}, "$db": "admin"}"#.into()),
        ("readConcern", r#"{"collection": "orders", "filter": {}, "readConcern": {"level": "local"}}"#.into()),
        // Collections not chosen, Chopmark's own, the server's own, another database's.
        ("a collection not chosen", r#"{"collection": "customers", "filter": {}}"#.into()),
        ("system.js", r#"{"collection": "system.js", "filter": {}}"#.into()),
        ("chopmark.applied", r#"{"collection": "chopmark.applied", "filter": {}}"#.into()),
        ("another database", r#"{"collection": "admin.system.users", "filter": {}}"#.into()),
        // Shapes: both forms at once, neither, the wrong types, limits that mean something else.
        ("filter and pipeline", r#"{"collection": "orders", "filter": {}, "pipeline": []}"#.into()),
        ("neither", r#"{"collection": "orders"}"#.into()),
        ("a pipeline that is not a list", r#"{"collection": "orders", "pipeline": {"$match": {}}}"#.into()),
        ("a filter that is not a document", r#"{"collection": "orders", "filter": "x"}"#.into()),
        ("limit 0 (no limit, to MongoDB)", r#"{"collection": "orders", "filter": {}, "limit": 0}"#.into()),
        ("a negative limit", r#"{"collection": "orders", "filter": {}, "limit": -5}"#.into()),
        ("a negative skip", r#"{"collection": "orders", "filter": {}, "skip": -1}"#.into()),
        ("two keys of one name", r#"{"collection": "orders", "filter": {"a": "1", "a": {"$where": "1"}}}"#.into()),
    ];
    for (what, request) in cases {
        let outcome = check_read(&request);
        assert!(outcome.is_err(), "{what}: accepted: {request}");
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_17_ordinary_reads_pass_and_the_command_carries_chopmarks_own_time_limit() {
    let cmd = check_read(
        r#"{"collection": "orders", "filter": {"status": "open", "total": {"$gt": {"$numberDecimal": "10"}}, "qty": {"$gte": 5}, "maxTimeMS": 999999}, "projection": {"_id": 1, "status": 1}, "sort": {"total": -1, "_id": 1}, "skip": 2, "limit": 10}"#,
    )
    .expect("an ordinary find");
    let d = read(&cmd).expect("the command is BSON Chopmark can read");
    let text = ejson(&d);
    // The one top-level maxTimeMS is Chopmark's; a field of that name in the filter is a field.
    let t = top_field(&cmd, "maxTimeMS").expect("maxTimeMS");
    assert!(t == i32v(1234) || t == i64v(1234), "{t:?}");
    assert!(text.contains(r#""filter":{"status":"open""#), "{text}");
    // The sort keeps the agent's order of keys (it decides the order of the results).
    let (t, sort) = top_field(&cmd, "sort").expect("sort");
    assert_eq!(t, 0x03);
    assert_eq!(all_keys(&sort), vec!["total", "_id"], "{text}");
    assert!(top_field(&cmd, "$db") == Some(st("shop")), "the database is Chopmark's, never the agent's");
    let pipeline = check_read(
        r#"{"collection": "orders", "pipeline": [{"$match": {"status": "open"}}, {"$project": {"x": {"$add": ["$a", 1]}}}, {"$addFields": {"y": "$x"}}, {"$set": {"z": 1}}, {"$unset": "z"}, {"$sort": {"x": 1}}, {"$skip": 1}, {"$limit": 5}, {"$group": {"_id": "$status", "n": {"$sum": 1}}}, {"$unwind": "$items"}, {"$sortByCount": "$status"}, {"$bucket": {"groupBy": "$qty", "boundaries": [0, 10], "default": "other"}}, {"$replaceRoot": {"newRoot": "$x"}}, {"$replaceWith": "$x"}, {"$sample": {"size": 3}}, {"$count": "n"}, {"$facet": {"a": [{"$match": {}}, {"$count": "n"}]}}]}"#,
    );
    assert!(pipeline.is_ok(), "every allowed stage: {pipeline:?}");
    assert!(check_read(r#"{"collection": "orders", "filter": {}, "limit": 1000}"#).is_ok(), "a limit over readMaxRows is held to it, not refused");
}

// ---- MG-U-18 and MG-U-19: the marker collection and the shape, from recorded replies -------

fn uuid_el() -> El {
    bin(4, &unhex("00112233445566778899aabbccddeeff"))
}

/// A listCollections entry as the manual shows it.
fn entry(name: &str, kind: &str, options: Vec<u8>) -> Vec<u8> {
    doc(&[
        ("name", st(name)),
        ("type", st(kind)),
        ("options", sub(options)),
        ("info", sub(doc(&[("readOnly", boolean(false)), ("uuid", uuid_el())]))),
        ("idIndex", sub(doc(&[("v", i32v(2)), ("key", sub(doc(&[("_id", i32v(1))]))), ("name", st("_id_"))]))),
    ])
}

fn id_index() -> Vec<u8> {
    doc(&[("v", i32v(2)), ("key", sub(doc(&[("_id", i32v(1))]))), ("name", st("_id_"))])
}

#[test]
#[ignore = "not built yet"]
fn mg_u_18_a_marker_collection_that_can_lose_markers_or_is_not_a_collection_is_refused() {
    let plain = entry("chopmark.applied", "collection", doc(&[]));
    assert!(check_marker(&plain, &[id_index()]).is_ok());
    let ttl = doc(&[("v", i32v(2)), ("key", sub(doc(&[("appliedAt", i32v(1))]))), ("name", st("appliedAt_1")), ("expireAfterSeconds", i32v(3600))]);
    for (what, e, idx) in [
        ("a TTL index", plain.clone(), vec![id_index(), ttl]),
        ("capped", entry("chopmark.applied", "collection", doc(&[("capped", boolean(true)), ("size", i64v(4096))])), vec![id_index()]),
        (
            "a validator",
            entry("chopmark.applied", "collection", doc(&[("validator", sub(doc(&[("digest", sub(doc(&[("$type", st("string"))])))])))])),
            vec![id_index()],
        ),
        (
            "clustered with expireAfterSeconds",
            entry(
                "chopmark.applied",
                "collection",
                doc(&[("clusteredIndex", sub(doc(&[("key", sub(doc(&[("_id", i32v(1))]))), ("unique", boolean(true))]))), ("expireAfterSeconds", i64v(60))]),
            ),
            vec![],
        ),
        (
            "clustered",
            entry("chopmark.applied", "collection", doc(&[("clusteredIndex", sub(doc(&[("key", sub(doc(&[("_id", i32v(1))]))), ("unique", boolean(true))])))])),
            vec![],
        ),
        ("a view in its place", entry("chopmark.applied", "view", doc(&[("viewOn", st("x")), ("pipeline", arr(&[]))])), vec![]),
        ("time series", entry("chopmark.applied", "timeseries", doc(&[("timeseries", sub(doc(&[("timeField", st("t"))])))])), vec![]),
        ("encrypted fields", entry("chopmark.applied", "collection", doc(&[("encryptedFields", sub(doc(&[("fields", arr(&[]))])))])), vec![id_index()]),
    ] {
        let why = check_marker(&e, &idx).expect_err(what);
        assert!(!why.is_empty(), "{what}");
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_19_a_shape_that_changed_after_the_review_is_named() {
    let options = |validator: &str| {
        doc(&[
            ("validator", sub(doc(&[("status", sub(doc(&[("$type", st(validator))])))]))),
            ("validationLevel", st("strict")),
            ("validationAction", st("error")),
        ])
    };
    let reviewed = shape(&entry("orders", "collection", options("string")), &[id_index()]);
    assert_eq!(shape_difference(&reviewed, &shape(&entry("orders", "collection", options("string")), &[id_index()])), None, "the same shape");
    let mut other_uuid = entry("orders", "collection", options("string"));
    let at = other_uuid.windows(16).position(|w| w == unhex("00112233445566778899aabbccddeeff").as_slice()).unwrap();
    other_uuid[at] = 0xff;
    let ttl = doc(&[("v", i32v(2)), ("key", sub(doc(&[("at", i32v(1))]))), ("name", st("at_1")), ("expireAfterSeconds", i32v(60))]);
    let unique = doc(&[("v", i32v(2)), ("key", sub(doc(&[("sku", i32v(1))]))), ("name", st("sku_1")), ("unique", boolean(true))]);
    let warn = doc(&[
        ("validator", sub(doc(&[("status", sub(doc(&[("$type", st("string"))])))]))),
        ("validationLevel", st("strict")),
        ("validationAction", st("warn")),
    ]);
    for (what, now, names) in [
        ("a validator changed", shape(&entry("orders", "collection", options("int")), &[id_index()]), "validator"),
        ("validationAction warn", shape(&entry("orders", "collection", warn), &[id_index()]), "validat"),
        ("an index added", shape(&entry("orders", "collection", options("string")), &[id_index(), unique]), "index"),
        ("a TTL index added", shape(&entry("orders", "collection", options("string")), &[id_index(), ttl]), "index"),
        ("the collection made again (another UUID)", shape(&other_uuid, &[id_index()]), "collection"),
        ("now a view", shape(&entry("orders", "view", doc(&[("viewOn", st("x")), ("pipeline", arr(&[]))])), &[]), "view"),
    ] {
        let why = shape_difference(&reviewed, &now).unwrap_or_else(|| panic!("{what}: no difference found"));
        assert!(why.contains(names), "{what}: {why}");
    }
}

// ---- MG-U-20: the privilege comparison, from recorded connectionStatus replies -------------

fn privilege(collection: &str, actions: &[&str]) -> El {
    sub(doc(&[
        ("resource", sub(doc(&[("db", st("shop")), ("collection", st(collection))]))),
        ("actions", arr(&actions.iter().map(|a| st(a)).collect::<Vec<_>>())),
    ]))
}

/// connectionStatus with showPrivileges: true, as the manual shows its shape.
fn status_reply(user: &str, roles: &[(&str, &str)], privileges: Vec<El>) -> Vec<u8> {
    doc(&[
        (
            "authInfo",
            sub(doc(&[
                ("authenticatedUsers", arr(&[sub(doc(&[("user", st(user)), ("db", st("admin"))]))])),
                ("authenticatedUserRoles", arr(&roles.iter().map(|(r, db)| sub(doc(&[("role", st(r)), ("db", st(db))]))).collect::<Vec<_>>())),
                ("authenticatedUserPrivileges", arr(&privileges)),
            ])),
        ),
        ("ok", dbl(1.0)),
    ])
}

fn writer_privileges() -> Vec<El> {
    vec![
        privilege("orders", &["find", "insert", "listIndexes", "update"]),
        privilege("", &["listCollections"]),
        privilege("chopmark.applied", &["find", "insert", "listIndexes"]),
        privilege("chopmark.installation", &["find"]),
    ]
}

#[test]
#[ignore = "not built yet"]
fn mg_u_20_exactly_what_init_granted_passes_and_one_privilege_more_is_refused() {
    let w = writer_expected();
    assert!(check_privileges(&status_reply("chopmark_writer", &[("chopmark_writer", "shop")], writer_privileges()), &w).is_ok());
    let reader_ok = status_reply("chopmark_reader", &[("chopmark_reader", "shop")], vec![privilege("orders", &["find"])]);
    assert!(check_privileges(&reader_ok, &reader_expected()).is_ok());
    let with = |extra: El| {
        let mut p = writer_privileges();
        p.push(extra);
        status_reply("chopmark_writer", &[("chopmark_writer", "shop")], p)
    };
    let any_resource = sub(doc(&[("resource", sub(doc(&[("anyResource", boolean(true))]))), ("actions", arr(&[st("find")]))]));
    let cluster = sub(doc(&[("resource", sub(doc(&[("cluster", boolean(true))]))), ("actions", arr(&[st("killop")]))]));
    for (what, reply) in [
        (
            "an extra action",
            status_reply("chopmark_writer", &[("chopmark_writer", "shop")], {
                let mut p = writer_privileges();
                p[0] = privilege("orders", &["find", "insert", "listIndexes", "update", "remove"]);
                p
            }),
        ),
        ("an extra resource", with(privilege("customers", &["find"]))),
        ("the whole database", with(privilege("", &["find"]))),
        ("system.js", with(privilege("system.js", &["find"]))),
        ("anyResource", with(any_resource)),
        ("the cluster", with(cluster)),
        ("the built-in read role", status_reply("chopmark_writer", &[("chopmark_writer", "shop"), ("read", "shop")], writer_privileges())),
        ("a role in admin", status_reply("chopmark_writer", &[("chopmark_writer", "shop"), ("backup", "admin")], writer_privileges())),
        ("a privilege missing", status_reply("chopmark_writer", &[("chopmark_writer", "shop")], writer_privileges()[1..].to_vec())),
        ("dropCollection on the marker", with(privilege("chopmark.applied", &["dropCollection"]))),
    ] {
        assert!(check_privileges(&reply, &w).is_err(), "{what}: accepted");
    }
    // The reader with the writer's privileges is refused.
    assert!(check_privileges(&status_reply("chopmark_reader", &[("chopmark_reader", "shop")], writer_privileges()), &reader_expected()).is_err());
}
