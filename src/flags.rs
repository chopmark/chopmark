// What the change sheet lists under "Look at these first" (design section 24.4): every
// flag of a change, where it is, and of what kind. Pure logic over the change view; the
// page renders it, and the Inbox counts it.
//
// Kinds: a character that does not show, or a word that mixes alphabets (in a value, in
// the agent's reason, in a table or column name); a value stored differently than the
// agent asked; a cell the database changed although it was not asked; a cell that
// becomes null or empty text; before and after that differ only in white space at an
// end; a new row's time filled when the change was proposed, and the warning about the
// database's time zone; a delete Chopmark could not undo.

use crate::model::Action;
use crate::page::{edge_space, mixed_alphabet_letters, name_unseen, unseen_characters};
use crate::model::Cell;
use crate::view::{CellView, ChangeView};

/// Where a flag is.
#[derive(Clone, Debug, PartialEq)]
pub enum Place {
    /// The delete as a whole.
    Undo,
    /// The table's schema or name.
    Table,
    /// The agent's reason.
    Reason,
    /// A column's name (its index in the table).
    Column(usize),
    /// A cell: the row's index in the change, the column's index in the table.
    Cell { row: usize, col: usize },
}

/// Which text of a cell a flag is about: the one text there is (a reason, a name, a new
/// row's value, a deleted row's value, or the after value of an update), the before value
/// of an update, or both of its values (design section 24.12).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    This,
    Before,
    Both,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    /// Chopmark could not undo this delete; the short sentence why.
    Undo(String),
    /// Characters that do not show.
    Unseen(Vec<char>, Side),
    /// The Cyrillic or Greek letters of a word that also holds Latin letters.
    Mixed(Vec<char>, Side),
    /// Asked for one text, stored another.
    Asked { asked: Cell, stored: Cell },
    /// Not asked, but the database changed it.
    ByDatabase,
    /// The cell becomes null or empty text ("null" or "empty text").
    Becomes(&'static str),
    /// Before and after differ only in white space at the start, the end, or both.
    EdgeSpace(&'static str),
    /// A new row's cell the database filled with the time when the change was proposed.
    Time,
    /// The database's sessions start in another time zone: its name.
    Zone(String),
}

impl Kind {
    /// The word the page's markup carries for the kind (data-flag).
    pub fn code(&self) -> &'static str {
        match self {
            Kind::Undo(_) => "undo",
            Kind::Unseen(..) => "unseen",
            Kind::Mixed(..) => "mixed",
            Kind::Asked { .. } => "asked",
            Kind::ByDatabase => "database",
            Kind::Becomes("null") => "null",
            Kind::Becomes(_) => "empty",
            Kind::EdgeSpace(_) => "space",
            Kind::Time => "time",
            Kind::Zone(_) => "zone",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Flag {
    pub place: Place,
    pub kind: Kind,
}

/// What the Inbox says of a waiting change: how many flags (the delete's undo aside),
/// and whether it cannot be undone.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FlagCount {
    pub flags: usize,
    pub cannot_undo: bool,
}

fn text_flags(text: &str, place: &Place, out: &mut Vec<Flag>) {
    for kind in text_kinds(&Some(text.to_string()), &None) {
        out.push(Flag { place: place.clone(), kind });
    }
}

/// The two flags of what a person cannot see, for a text and, for an update, the text it
/// replaces: characters that do not show, and words that mix alphabets. A character found
/// on both sides is one flag (design section 24.12).
pub fn text_kinds(this: &Cell, before: &Cell) -> Vec<Kind> {
    let mut out = Vec::new();
    for (find, make) in [
        (unseen_characters as fn(&str) -> Vec<char>, Kind::Unseen as fn(Vec<char>, Side) -> Kind),
        (mixed_alphabet_letters, Kind::Mixed),
    ] {
        let now = this.as_deref().map(find).unwrap_or_default();
        let was = before.as_deref().map(find).unwrap_or_default();
        let side = match (now.is_empty(), was.is_empty()) {
            (true, true) => continue,
            (false, true) => Side::This,
            (true, false) => Side::Before,
            (false, false) => Side::Both,
        };
        let mut chars = now;
        for c in was {
            if !chars.contains(&c) {
                chars.push(c);
            }
        }
        out.push(make(chars, side));
    }
    out
}

fn value(cell: &Option<Cell>) -> Cell {
    cell.clone().flatten()
}

/// The flags of one cell, in the order the page lists them. The cell's notes on the page
/// and every summary (Look at these first, the Inbox's count, the patterns' order) come
/// from this one function (design section 24.12).
pub fn cell_flags(action: Action, cell: &CellView) -> Vec<Kind> {
    let mut out = Vec::new();
    match action {
        Action::Delete => out.extend(text_kinds(&value(&cell.before), &None)),
        Action::Insert => {
            out.extend(text_kinds(&value(&cell.after), &None));
            if cell.kind == "asked-differs" {
                out.push(Kind::Asked { asked: value(&cell.asked), stored: value(&cell.after) });
            }
            if cell.filled == Some("time") {
                out.push(Kind::Time);
                if let Some(Some(zone)) = &cell.utc {
                    out.push(Kind::Zone(zone.clone()));
                }
            }
        }
        Action::Update => {
            if cell.kind == "unchanged" {
                return out;
            }
            let (before, after) = (value(&cell.before), value(&cell.after));
            out.extend(text_kinds(&after, &before));
            if cell.kind == "asked-differs" {
                out.push(Kind::Asked { asked: value(&cell.asked), stored: after.clone() });
            }
            if cell.kind == "database" {
                out.push(Kind::ByDatabase);
            }
            match (&before, &after) {
                (Some(_), None) => out.push(Kind::Becomes("null")),
                (b, Some(a)) if a.is_empty() && b.as_deref() != Some("") => out.push(Kind::Becomes("empty text")),
                _ => {}
            }
            if let Some(where_) = edge_space(&before, &after) {
                out.push(Kind::EdgeSpace(where_));
            }
        }
    }
    out
}

/// Every flag of a change, in the order the page lists them: the delete's undo, the
/// table's name, the reason, column names, then the cells row by row.
pub fn flags(view: &ChangeView) -> Vec<Flag> {
    let mut out = Vec::new();
    if view.action == Action::Delete
        && let Some(why) = view.undo_summary.as_ref().or(view.undo_note.as_ref())
    {
        out.push(Flag { place: Place::Undo, kind: Kind::Undo(why.clone()) });
    }
    let (schema, name) = &view.table_parts;
    let mut hidden = name_unseen(schema);
    for c in name_unseen(name) {
        if !hidden.contains(&c) {
            hidden.push(c);
        }
    }
    if !hidden.is_empty() {
        out.push(Flag { place: Place::Table, kind: Kind::Unseen(hidden, Side::This) });
    }
    let mut mixed = mixed_alphabet_letters(schema);
    for c in mixed_alphabet_letters(name) {
        if !mixed.contains(&c) {
            mixed.push(c);
        }
    }
    if !mixed.is_empty() {
        out.push(Flag { place: Place::Table, kind: Kind::Mixed(mixed, Side::This) });
    }
    text_flags(&view.reason, &Place::Reason, &mut out);
    for (i, (column, _)) in view.columns.iter().enumerate() {
        let hidden = name_unseen(column);
        if !hidden.is_empty() {
            out.push(Flag { place: Place::Column(i), kind: Kind::Unseen(hidden, Side::This) });
        }
        let mixed = mixed_alphabet_letters(column);
        if !mixed.is_empty() {
            out.push(Flag { place: Place::Column(i), kind: Kind::Mixed(mixed, Side::This) });
        }
    }
    let keys: Vec<usize> = view.primary_key.iter().filter_map(|k| view.columns.iter().position(|c| &c.0 == k)).collect();
    // Ruling R3 of the owner's decisions: a column MySQL sets itself (ON UPDATE, generated, a time
    // it fills on an insert) is not a flagged value; the page says it in one plain line.
    let mysql = view.engine.as_deref() == Some(crate::engine::MYSQL);
    for (r, row) in view.rows.iter().enumerate() {
        for cell in &row.changed {
            for kind in cell_flags(view.action, cell) {
                if mysql && matches!(kind, Kind::ByDatabase | Kind::Time) {
                    continue;
                }
                out.push(Flag { place: Place::Cell { row: r, col: cell.index }, kind });
            }
        }
        // An update's key that the change leaves as it is still says which row is written:
        // characters that do not show and look-alike letters in it are flagged too, so that
        // `admin` and `admin` with a zero-width space are told apart (design section 26.14, C6).
        if view.action == Action::Update {
            for cell in row.untouched.iter().filter(|c| keys.contains(&c.index)) {
                for kind in text_kinds(&value(&cell.before), &None) {
                    out.push(Flag { place: Place::Cell { row: r, col: cell.index }, kind });
                }
            }
        }
    }
    out
}

pub fn count(view: &ChangeView) -> FlagCount {
    let all = flags(view);
    FlagCount { flags: all.iter().filter(|f| f.place != Place::Undo).count(), cannot_undo: all.iter().any(|f| f.place == Place::Undo) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ChangeColumn, OrderedMap, RowImages, Status};

    fn update(before: Vec<Cell>, after: Vec<Cell>, asked: Vec<(&str, Cell)>) -> ChangeView {
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000041", Status::Pending, "2026-12-16T00:00:00.000Z");
        change.columns = ["id", "plan", "note"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        change.primary_key = vec!["id".into()];
        let key = OrderedMap(vec![("id".into(), "1".into())]);
        change.rows = vec![RowImages {
            key: key.clone(),
            after_key: key,
            asked: OrderedMap(asked.into_iter().map(|(k, v)| (k.to_string(), v)).collect()),
            before,
            after,
            filled: OrderedMap::default(),
        }];
        crate::view::change_view(&change, String::new())
    }

    #[test]
    fn an_updates_key_with_hidden_characters_is_flagged_where_it_stays_the_same() {
        // Design section 26.14, C6: the key names the row that is written.
        let s = |v: &str| Some(v.to_string());
        let view = update(vec![s("ad\u{200b}min"), s("free"), s("x")], vec![s("ad\u{200b}min"), s("pro"), s("x")], vec![("plan", s("pro"))]);
        let all = flags(&view);
        assert_eq!(all, [Flag { place: Place::Cell { row: 0, col: 0 }, kind: Kind::Unseen(vec!['\u{200b}'], Side::This) }]);
        assert_eq!(count(&view).flags, 1, "the Inbox counts it too");
        let mixed = update(vec![s("p\u{0430}ypal"), s("free"), s("x")], vec![s("p\u{0430}ypal"), s("pro"), s("x")], vec![("plan", s("pro"))]);
        assert_eq!(flags(&mixed), [Flag { place: Place::Cell { row: 0, col: 0 }, kind: Kind::Mixed(vec!['\u{0430}'], Side::This) }]);
        let plain = update(vec![s("admin"), s("free"), s("x")], vec![s("admin"), s("pro"), s("x")], vec![("plan", s("pro"))]);
        assert!(flags(&plain).is_empty(), "a plain key is not flagged");
    }

    #[test]
    fn a_cell_that_becomes_null_or_empty_text_is_a_flag_and_a_plain_change_has_none() {
        // Design section 24.4: the two new kinds.
        let s = |v: &str| Some(v.to_string());
        let view = update(vec![s("1"), s("free"), s("x")], vec![s("1"), s("free"), None], vec![("note", None)]);
        assert_eq!(flags(&view), vec![Flag { place: Place::Cell { row: 0, col: 2 }, kind: Kind::Becomes("null") }]);
        assert_eq!(count(&view), FlagCount { flags: 1, cannot_undo: false });
        let view = update(vec![s("1"), s("free"), s("x")], vec![s("1"), s("free"), s("")], vec![("note", s(""))]);
        assert_eq!(flags(&view)[0].kind, Kind::Becomes("empty text"));
        // Asked to stay empty: nothing becomes empty.
        let view = update(vec![s("1"), s("free"), s("")], vec![s("1"), s("pro"), s("")], vec![("plan", s("pro")), ("note", s(""))]);
        assert!(flags(&view).is_empty(), "{:?}", flags(&view));
    }

    #[test]
    fn hidden_characters_mixed_words_stored_differently_and_edge_spaces_are_flags() {
        let s = |v: &str| Some(v.to_string());
        let view = update(vec![s("1"), s("free"), s("x")], vec![s("1"), s("pro\u{200b}"), s("x ")], vec![("plan", s("pro\u{200b}")), ("note", s("x "))]);
        let kinds: Vec<&str> = flags(&view).iter().map(|f| f.kind.code()).collect();
        assert_eq!(kinds, ["unseen", "space"]);
        let view = update(vec![s("1"), s("free"), s("x")], vec![s("1"), s("p\u{430}ypal"), s("1.01")], vec![("plan", s("p\u{430}ypal")), ("note", s("1.005"))]);
        let all = flags(&view);
        assert_eq!(all[0].kind, Kind::Mixed(vec!['\u{430}'], Side::This));
        assert_eq!(all[1].kind, Kind::Asked { asked: s("1.005"), stored: s("1.01") });
        let mut view = update(vec![s("1"), s("free"), s("x")], vec![s("1"), s("free"), s("x")], vec![]);
        view.reason = "Fix p\u{430}ypal\u{200b}".into();
        assert_eq!(flags(&view).iter().map(|f| (f.place.clone(), f.kind.code())).collect::<Vec<_>>(), [(Place::Reason, "unseen"), (Place::Reason, "mixed")]);
    }

    #[test]
    fn a_hidden_character_on_the_before_side_is_a_flag_too() {
        // Design section 24.12: the summary and the cell agree; "pro<U+200B>" to "pro".
        let s = |v: &str| Some(v.to_string());
        let view = update(vec![s("1"), s("pro\u{200b}"), s("x")], vec![s("1"), s("pro"), s("x")], vec![("plan", s("pro"))]);
        let all = flags(&view);
        assert_eq!(all.iter().filter(|f| f.kind.code() == "unseen").count(), 1, "{all:?}");
        assert_eq!(count(&view).flags, 1);
        // The same character on both sides is one flag, not two.
        let view = update(vec![s("1"), s("a\u{200b}"), s("x")], vec![s("1"), s("b\u{200b}"), s("x")], vec![("plan", s("b\u{200b}"))]);
        assert_eq!(flags(&view).iter().filter(|f| f.kind.code() == "unseen").count(), 1);
        assert_eq!(flags(&view)[0].kind, Kind::Unseen(vec!['\u{200b}'], Side::Both));
        let view = update(vec![s("1"), s("pro\u{200b}"), s("x")], vec![s("1"), s("pro"), s("x")], vec![("plan", s("pro"))]);
        assert_eq!(flags(&view)[0].kind, Kind::Unseen(vec!['\u{200b}'], Side::Before));
    }

    #[test]
    fn a_delete_that_cannot_be_undone_is_listed_first_and_counted_apart() {
        let s = |v: &str| Some(v.to_string());
        let mut view = update(vec![s("1"), s("free"), s("x")], vec![s("1"), s("free"), None], vec![("note", None)]);
        view.action = Action::Delete;
        for cell in view.rows[0].changed.iter_mut() {
            cell.kind = "deleted";
            cell.after = None;
        }
        view.undo_summary = Some("column id of public.t takes numbers from a sequence that cannot give them back".into());
        assert_eq!(flags(&view)[0].kind.code(), "undo");
        assert_eq!(count(&view), FlagCount { flags: 0, cannot_undo: true });
    }
}
