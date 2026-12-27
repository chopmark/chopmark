// The rows family (Postgres today; MySQL later): the agent's propose arguments, checked
// for shape before any database work (moved from preview.rs; plan step R3). Pure logic.

use crate::config::Limits;
use crate::model::{Action, Cell, Operation, OrderedMap, RowImages};
use crate::page::thousands;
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

/// The most values one change names, counted over all its operations: key values, set values,
/// inserted values (MySQL ruling G2; Postgres ruling P2-1). More is refused before any work on
/// the list, on every engine of the rows family.
pub const MAX_VALUES: usize = 20_000;

/// The values a proposal's operations name, counted from the agent's arguments as they came
/// (each operation's key, set, insert and delete maps by their length), before anything else
/// reads them; None when the operations are not a list (parse_input says why).
pub fn values_named(operations: Option<&Value>) -> Option<usize> {
    let ops = operations?.as_array()?;
    Some(ops.iter().map(|op| ["key", "set", "insert", "delete"].iter().map(|k| op.get(*k).and_then(Value::as_object).map_or(0, serde_json::Map::len)).sum::<usize>()).sum())
}

/// The values the operations of a change name, counted the same way, for a change made from a
/// record (an undo), which does not pass through `values_named`.
pub fn values_in(operations: &[Operation]) -> usize {
    operations.iter().map(|op| op.key.0.len() + op.set.0.len() + op.insert.as_ref().map_or(0, |m| m.0.len()) + op.delete.as_ref().map_or(0, |m| m.0.len())).sum()
}

/// The operations that undo an insert of these rows: each is deleted by its key.
pub fn undo_of_insert(rows: &[RowImages]) -> Vec<Operation> {
    rows.iter().map(|row| Operation::delete(row.key.clone())).collect()
}

/// The operations that undo a delete: each row inserted whole, every column but the generated
/// ones, a null included. `columns` in the order of the rows' cells; `generated` in the same order.
pub fn undo_of_delete(columns: &[&str], generated: &[bool], deleted: &[&[Cell]]) -> Vec<Operation> {
    let given: Vec<(usize, &str)> = columns.iter().copied().enumerate().filter(|(i, _)| !generated.get(*i).copied().unwrap_or(false)).collect();
    deleted
        .iter()
        .map(|cells| Operation::insert(OrderedMap(given.iter().map(|(i, name)| (name.to_string(), cells.get(*i).cloned().flatten())).collect())))
        .collect()
}

/// Why the value limit would refuse the undo of a change, or None: the note, and the same in short
/// for the page (ruling R-UNDO-1). `undo`: the operations the undo would hold, from the functions
/// above, so the count is the one `propose_undo` makes.
pub fn undo_over_value_limit(undo: &[Operation]) -> Option<(String, String)> {
    let n = values_in(undo);
    (n > MAX_VALUES).then(|| {
        let why = format!("its undo would name {} values, and one change names at most {}", thousands(n), thousands(MAX_VALUES));
        (why.clone(), why)
    })
}

/// The refusal of a change that names more than MAX_VALUES values: one sentence for every
/// engine, the number in plain digits.
pub fn too_many_values(n: usize) -> String {
    format!(
        "This change names {n} values over its operations (key values, set values and inserted values counted together), and one change names at most 20,000. Nothing was proposed. Send smaller changes, each of at most 20,000 values."
    )
}

/// The value limit for a proposal's arguments, as the agent sent them: the refusal, or None.
pub fn over_value_limit(operations: Option<&Value>) -> Option<Refusal> {
    values_named(operations).filter(|n| *n > MAX_VALUES).map(|n| Refusal(too_many_values(n)))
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

#[cfg(test)]
mod undo_tests {
    use super::*;

    #[test]
    fn r_undo_1_the_undo_of_a_delete_counts_every_column_but_the_generated_ones() {
        let names: Vec<String> = (0..42).map(|i| format!("c{i}")).collect();
        let columns: Vec<&str> = names.iter().map(String::as_str).collect();
        let generated: Vec<bool> = (0..42).map(|i| i == 41).collect();
        let cells: Vec<Cell> = (0..42).map(|i| (i % 2 == 0).then(|| "x".to_string())).collect();
        let deleted = |rows: usize| vec![cells.as_slice(); rows];
        let (note, _) = undo_over_value_limit(&undo_of_delete(&columns, &generated, &deleted(500))).expect("500 rows of 41 values, nulls included");
        assert_eq!(note, "its undo would name 20,500 values, and one change names at most 20,000");
        // Exactly the limit is allowed (ruling R-UNDO-2).
        assert!(undo_over_value_limit(&undo_of_delete(&columns[..40], &generated[..40], &deleted(500))).is_none());
        assert!(undo_over_value_limit(&undo_of_delete(&columns[..40], &generated[..40], &deleted(501))).is_some());
    }
}
