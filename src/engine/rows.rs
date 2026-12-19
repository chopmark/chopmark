// The rows family (Postgres today; MySQL later): the agent's propose arguments, checked
// for shape before any database work (moved from preview.rs; plan step R3). Pure logic.

use crate::config::Limits;
use crate::model::{Action, Cell, Operation, OrderedMap};
use crate::refusal::{Refusal, json_string, parse_reason};
use serde_json::Value;

/// What the agent asked for a rows-family change, checked for shape.
#[derive(Debug)]
pub struct PreviewInput {
    pub table: Value,
    pub reason: String,
    /// Every operation's action; one per change (design section 23, D1).
    pub action: Action,
    pub operations: Vec<Operation>,
}

/// Checks the shape of the agent's input (interface section 7).
pub fn parse_input(table: Option<&Value>, reason: Option<&Value>, operations: Option<&Value>, limits: &Limits) -> Result<PreviewInput, Refusal> {
    let reason = parse_reason(reason)?;
    let ops = match operations {
        Some(Value::Array(ops)) if !ops.is_empty() => ops,
        _ => return Err(Refusal("Give at least one operation.".into())),
    };
    if ops.len() as u64 > limits.max_rows {
        return Err(Refusal(format!(
            "A change may touch at most {} rows; this one has {} operations. Split it into smaller changes.",
            limits.max_rows,
            ops.len()
        )));
    }
    let mut parsed: Vec<Operation> = Vec::new();
    for (i, op) in ops.iter().enumerate() {
        let n = i + 1;
        let texts = |object: &serde_json::Map<String, Value>, what: &str| -> Result<OrderedMap<String>, Refusal> {
            let mut out = Vec::new();
            for (column, value) in object {
                let Value::String(text) = value else { return Err(Refusal(format!("Operation {n}: {what} values must be text."))) };
                out.push((column.clone(), text.clone()));
            }
            Ok(OrderedMap(out))
        };
        let cells = |object: &serde_json::Map<String, Value>| -> Result<OrderedMap<Cell>, Refusal> {
            let mut out = Vec::new();
            for (column, value) in object {
                match value {
                    Value::String(text) => out.push((column.clone(), Some(text.clone()))),
                    Value::Null => out.push((column.clone(), None)),
                    _ => return Err(Refusal(format!("Operation {n}: values must be text or null."))),
                }
            }
            Ok(OrderedMap(out))
        };
        // A field Chopmark does not know is refused, not dropped: the agent may have meant
        // it to change something (design section 23.16, S8).
        if let Value::Object(fields) = op
            && let Some(unknown) = fields.keys().find(|k| !["key", "set", "insert", "delete"].contains(&k.as_str()))
        {
            return Err(Refusal(format!(
                "Operation {n} has the field {}, which Chopmark does not know: an operation holds only \"key\" and \"set\", or \"insert\", or \"delete\". Nothing was proposed.",
                json_string(unknown)
            )));
        }
        let shapes = ["set", "insert", "delete"].iter().filter(|k| op.get(**k).is_some()).count();
        let operation = match (op.get("insert"), op.get("delete")) {
            (Some(_), Some(_)) => return Err(Refusal(mixed(n))),
            (Some(_), _) | (_, Some(_)) if shapes > 1 || op.get("key").is_some() || op.get("set").is_some() => {
                return Err(Refusal(mixed(n)));
            }
            (Some(Value::Object(insert)), None) => Operation::insert(cells(insert)?),
            (Some(_), None) => return Err(Refusal(format!("Operation {n}: \"insert\" must map each column to text or null."))),
            (None, Some(Value::Object(delete))) => Operation::delete(texts(delete, "primary key")?),
            (None, Some(_)) => return Err(Refusal(format!("Operation {n}: \"delete\" must map every primary key column to its text."))),
            (None, None) => {
                let (Some(Value::Object(key)), Some(Value::Object(set))) = (op.get("key"), op.get("set")) else {
                    return Err(Refusal(format!(
                        "Operation {n} must have \"key\" (primary key column to text) and \"set\" (column to text or null), or be an insert ({{\"insert\": {{column: text or null}}}}) or a delete ({{\"delete\": {{primary key column: text}}}})."
                    )));
                };
                Operation::update(texts(key, "primary key")?, cells(set)?)
            }
        };
        let all_texts = operation
            .key
            .0
            .iter()
            .map(|(_, v)| Some(v.as_str()))
            .chain(operation.set.0.iter().map(|(_, v)| v.as_deref()))
            .chain(operation.insert.iter().flat_map(|m| m.0.iter().map(|(_, v)| v.as_deref())))
            .chain(operation.delete.iter().flat_map(|m| m.0.iter().map(|(_, v)| Some(v.as_str()))))
            .collect::<Vec<_>>();
        if all_texts.iter().flatten().any(|t| t.contains('\0')) {
            return Err(Refusal(format!("Operation {n}: Postgres text cannot hold the NUL character.")));
        }
        // One action per change (design section 23, D1).
        if let Some(first) = parsed.first()
            && first.action() != operation.action()
        {
            return Err(Refusal(format!(
                "Every operation of one change must be the same action: operation 1 is {} and operation {n} is {}. Propose them as separate changes.",
                action_noun(first.action()),
                action_noun(operation.action())
            )));
        }
        parsed.push(operation);
    }
    let action = parsed[0].action();
    Ok(PreviewInput { table: table.cloned().unwrap_or(Value::Null), reason, action, operations: parsed })
}

fn mixed(n: usize) -> String {
    format!(
        "Operation {n} mixes the forms of an update, an insert and a delete. Give one of {{\"key\": ..., \"set\": ...}}, {{\"insert\": ...}} or {{\"delete\": ...}}."
    )
}

/// "an update", "an insert", "a delete".
pub fn action_noun(action: Action) -> &'static str {
    match action {
        Action::Update => "an update",
        Action::Insert => "an insert",
        Action::Delete => "a delete",
    }
}
