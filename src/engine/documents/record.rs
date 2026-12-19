// The documents of a format-2 record (engines plan 3.1; ASSUMPTIONS.md, R24 and R25), read
// and written without looking at anything else of the record:
//
//   documents: [{ "id": <the _id as Canonical Extended JSON>,
//                 "before": <standard base64 of the exact BSON bytes>,   (absent for an insert)
//                 "after":  <standard base64 of the exact BSON bytes>,   (absent for a delete)
//                 "asked":  <the agent's operation, as compact JSON text> }]
//
// Every value is a string, so nothing in a document's order is lost when the record, a
// `serde_json::Value`, is saved (P2). Reading is strict: an entry with another field, a
// value of another type, or base64 that is not canonical is refused, never guessed at.

use crate::model::Change;
use serde_json::{Map, Value as J};

/// One document of a record, its images as bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordDocument {
    pub id: String,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
    pub asked: String,
}

/// The record's documents, decoded from base64 (not yet read as BSON).
pub fn read_documents(change: &Change) -> Result<Vec<RecordDocument>, String> {
    let Some(J::Array(entries)) = &change.documents else {
        return Err("The record holds no list of documents.".into());
    };
    let mut out = Vec::with_capacity(entries.len());
    for (i, entry) in entries.iter().enumerate() {
        let n = i + 1;
        let J::Object(m) = entry else {
            return Err(format!("Document {n} of the record is not an object."));
        };
        for k in m.keys() {
            if !["id", "before", "after", "asked"].contains(&k.as_str()) {
                return Err(format!("Document {n} of the record has a field {k} that a format-2 record does not hold."));
            }
        }
        let text = |k: &str| -> Result<Option<&str>, String> {
            match m.get(k) {
                None => Ok(None),
                Some(J::String(s)) => Ok(Some(s)),
                Some(_) => Err(format!("Document {n} of the record has a {k} that is not text.")),
            }
        };
        let image = |k: &str| -> Result<Option<Vec<u8>>, String> {
            match text(k)? {
                None => Ok(None),
                Some(b64) => crate::util::base64_std_decode(b64)
                    .filter(|bytes| crate::util::base64_std(bytes) == b64)
                    .map(Some)
                    .ok_or_else(|| format!("Document {n} of the record has a {k} image that is not base64.")),
            }
        };
        let id = text("id")?.ok_or_else(|| format!("Document {n} of the record has no id."))?.to_string();
        let asked = text("asked")?.ok_or_else(|| format!("Document {n} of the record has no asked."))?.to_string();
        out.push(RecordDocument { id, before: image("before")?, after: image("after")?, asked });
    }
    Ok(out)
}

/// The record's `documents` field for these documents.
pub fn documents_value(docs: &[RecordDocument]) -> J {
    J::Array(
        docs.iter()
            .map(|d| {
                let mut m = Map::new();
                m.insert("id".into(), J::String(d.id.clone()));
                if let Some(b) = &d.before {
                    m.insert("before".into(), J::String(crate::util::base64_std(b)));
                }
                if let Some(a) = &d.after {
                    m.insert("after".into(), J::String(crate::util::base64_std(a)));
                }
                m.insert("asked".into(), J::String(d.asked.clone()));
                J::Object(m)
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Status;

    fn with(documents: J) -> Change {
        let mut c = crate::store::tests::sample("00000000-0000-4000-8000-0000000000b1", Status::Pending, "2026-12-18T00:00:00.000Z");
        c.documents = Some(documents);
        c
    }

    #[test]
    fn written_and_read_back_the_same() {
        let docs = vec![
            RecordDocument { id: "\"a\"".into(), before: Some(vec![5, 0, 0, 0, 0]), after: None, asked: "{}".into() },
            RecordDocument { id: "\"b\"".into(), before: None, after: Some(vec![1, 2, 3]), asked: "{\"insert\":{}}".into() },
        ];
        assert_eq!(read_documents(&with(documents_value(&docs))).unwrap(), docs);
    }

    #[test]
    fn each_refusal_of_a_records_documents() {
        let mut none = with(J::Null);
        none.documents = None;
        for (c, says) in [
            (none, "no list of documents"),
            (with(serde_json::json!({})), "no list of documents"),
            (with(serde_json::json!([5])), "Document 1 of the record is not an object"),
            (with(serde_json::json!([{"id": "1", "asked": "{}", "rows": []}])), "a field rows"),
            (with(serde_json::json!([{"id": 1, "asked": "{}"}])), "a id that is not text"),
            (with(serde_json::json!([{"asked": "{}"}])), "has no id"),
            (with(serde_json::json!([{"id": "1"}])), "has no asked"),
            (with(serde_json::json!([{"id": "1", "asked": "{}", "before": "//9="}])), "before image that is not base64"),
            (with(serde_json::json!([{"id": "1", "asked": "{}", "after": "!!"}])), "after image that is not base64"),
        ] {
            let e = read_documents(&c).unwrap_err();
            assert!(e.contains(says), "{e}");
        }
    }
}
