// Names and literals placed in SQL text.
//
// Values sent by the agent never reach SQL text: they travel as protocol
// parameters (see pg.rs). Two things are placed in SQL text, each through
// one function here:
//   - identifiers (schema, table, column, database names), and only names
//     read from the catalog: the `Ident` type can be made only by catalog
//     code, and `quote_ident` accepts nothing else;
//   - literals, only for statements that take no parameters (the role
//     password verifier in CREATE ROLE). `quote_literal` refuses to work
//     unless the connection has standard_conforming_strings on, so a
//     backslash is always just a backslash.

use serde::{Deserialize, Serialize};
use std::fmt;

/// A name as read from the Postgres catalog.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Ident(String);

impl Ident {
    /// Marks a string as read from the catalog. Only catalog code calls this.
    pub(crate) fn from_catalog(value: String) -> Ident {
        Ident(value)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Ident {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl fmt::Debug for Ident {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self.0)
    }
}

impl PartialEq<str> for Ident {
    fn eq(&self, other: &str) -> bool {
        self.0 == other
    }
}

/// Quotes a catalog name: double quotes, inner double quotes doubled.
pub fn quote_ident(name: &Ident) -> String {
    // A catalog name is never empty and never holds NUL; if one does, something is badly wrong.
    assert!(!name.0.is_empty() && !name.0.contains('\0'), "a catalog name was empty or held NUL");
    format!("\"{}\"", name.0.replace('"', "\"\""))
}

/// A name from the database as a message shows it: quoted as an identifier, with
/// every control character replaced by U+FFFD, so that a name cannot move the
/// terminal's cursor or start a line of its own (design section 22.2).
pub fn quote_shown(name: &str) -> String {
    let visible: String = name.chars().map(|c| if c.is_control() { '\u{FFFD}' } else { c }).collect();
    format!("\"{}\"", visible.replace('"', "\"\""))
}

/// True when a name has a control character, so SQL that names it cannot be shown as it is.
pub fn has_control(name: &str) -> bool {
    name.chars().any(char::is_control)
}

/// A name as Chopmark shows it to a person or to the agent (design section 23.16, S5): as
/// it is when it is a plain lower-case identifier, otherwise in double quotes with inner
/// double quotes doubled, as Postgres would need it. So two different names never show the
/// same: "a.b".c and a."b.c", accounts and "accounts ".
pub fn shown_name(name: &str) -> String {
    let b = name.as_bytes();
    let plain = !b.is_empty() && (b[0].is_ascii_lowercase() || b[0] == b'_') && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_');
    if plain { name.to_string() } else { format!("\"{}\"", name.replace('"', "\"\"")) }
}

pub fn qualified(schema: &Ident, name: &Ident) -> String {
    format!("{}.{}", quote_ident(schema), quote_ident(name))
}

/// Quotes a catalog name for SQL that is printed for a person and runs exactly as
/// printed (design section 25): as `quote_ident`, unless the name holds a character
/// the terminal shows as a token (a control character, or one that reorders text).
/// Such a name is written as a Unicode-escaped identifier, `U&"..."`, in which each
/// of those characters is `\XXXX` (or `\+XXXXXX`), a backslash is doubled and a double
/// quote doubled. Postgres reads it as the same name, and its text holds no character
/// that could move the cursor, so what is shown is what runs.
pub fn quote_visible(name: &Ident) -> String {
    if !name.0.chars().any(crate::term::needs_token) {
        return quote_ident(name);
    }
    assert!(!name.0.contains('\0'), "a catalog name held NUL");
    let mut out = String::from("U&\"");
    for c in name.0.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\"\""),
            c if crate::term::needs_token(c) && (c as u32) <= 0xFFFF => out.push_str(&format!("\\{:04X}", c as u32)),
            c if crate::term::needs_token(c) => out.push_str(&format!("\\+{:06X}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// As `quote_visible`, and a character that does not show (ruling C8 of round P3: every
/// Default_Ignorable code point, a format character, a space other than the plain one, ...; as the
/// page flags them) is Unicode-escaped too, so that a statement printed for a person holds no
/// character they cannot see. Postgres reads it as the same name.
pub fn quote_unseen(name: &Ident) -> String {
    let escaped = |c: char| crate::term::needs_token(c) || crate::page::is_unseen(c);
    if !name.0.chars().any(escaped) {
        return quote_ident(name);
    }
    assert!(!name.0.contains('\0'), "a catalog name held NUL");
    let mut out = String::from("U&\"");
    for c in name.0.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\"\""),
            c if escaped(c) && (c as u32) <= 0xFFFF => out.push_str(&format!("\\{:04X}", c as u32)),
            c if escaped(c) => out.push_str(&format!("\\+{:06X}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A name in a sentence (rulings C8 and F5 of round P3): as `shown_name`, with each character that
/// does not show, and each the terminal writes as a token (a control character, one that reorders
/// text), written as its token, `<U+XXXX>`; for the terminal and the agent alike. Where the agent
/// gets a name as a field of its own, it gets it as it is, with the list of such characters beside it.
pub fn shown_name_unseen(name: &str) -> String {
    crate::term::visible(&crate::page::unseen_tokens(&shown_name(name)))
}

/// `schema.name`, each part by `quote_unseen`: for a statement shown to a person.
pub fn qualified_unseen(schema: &Ident, name: &Ident) -> String {
    format!("{}.{}", quote_unseen(schema), quote_unseen(name))
}

/// `schema.name`, each part by `quote_visible`.
#[cfg(test)]
pub fn qualified_visible(schema: &Ident, name: &Ident) -> String {
    format!("{}.{}", quote_visible(schema), quote_visible(name))
}

/// Quotes a name Chopmark chose itself (role names), after checking it is plain.
pub fn quote_own_name(name: &str) -> Result<String, String> {
    let b = name.as_bytes();
    let ok = !b.is_empty()
        && b.len() <= 63
        && (b[0].is_ascii_lowercase() || b[0] == b'_')
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_');
    if ok { Ok(format!("\"{name}\"")) } else { Err(format!("Chopmark names must be lower-case letters, digits and underscores: {name:?}")) }
}

/// Quotes text as an SQL string literal. With standard_conforming_strings on,
/// the only special character inside '...' is the quote itself, which is
/// doubled. Refuses when the setting is off (backslashes would then escape),
/// and refuses NUL, which Postgres text cannot hold.
pub fn quote_literal(value: &str, standard_conforming_strings: bool) -> Result<String, String> {
    if !standard_conforming_strings {
        return Err("standard_conforming_strings is off on this connection; Chopmark will not place text in SQL".into());
    }
    if value.contains('\0') {
        return Err("the text holds a NUL character, which Postgres text cannot hold".into());
    }
    Ok(format!("'{}'", value.replace('\'', "''")))
}

/// A table as Chopmark shows it: schema and name, each as `shown_name` shows it (moved here
/// from catalog.rs in plan step R9, unchanged, so that the words of every engine, which are
/// always compiled, can reach it).
pub fn table_label(schema: &str, name: &str) -> String {
    format!("{}.{}", shown_name(schema), shown_name(name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_that_differ_never_show_the_same() {
        // Design section 23.16, S5.
        assert_eq!(shown_name("accounts"), "accounts");
        assert_eq!(shown_name("_t2"), "_t2");
        assert_eq!(shown_name("accounts "), "\"accounts \"");
        assert_eq!(shown_name("Accounts"), "\"Accounts\"");
        assert_eq!(shown_name("a.b"), "\"a.b\"");
        assert_eq!(shown_name("2fa"), "\"2fa\"");
        assert_eq!(shown_name("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(shown_name("role\u{200b}"), "\"role\u{200b}\"");
        assert_eq!(shown_name(""), "\"\"");
        assert_ne!(format!("{}.{}", shown_name("a.b"), shown_name("c")), format!("{}.{}", shown_name("a"), shown_name("b.c")));
    }

    #[test]
    fn identifiers_are_double_quoted_with_quotes_doubled() {
        assert_eq!(quote_ident(&Ident::from_catalog("items".into())), "\"items\"");
        assert_eq!(quote_ident(&Ident::from_catalog("<b>bold</b>".into())), "\"<b>bold</b>\"");
        assert_eq!(quote_ident(&Ident::from_catalog("a\"; DROP TABLE x; --".into())), "\"a\"\"; DROP TABLE x; --\"");
        assert_eq!(qualified(&Ident::from_catalog("public".into()), &Ident::from_catalog("Mixed Case".into())), "\"public\".\"Mixed Case\"");
    }

    #[test]
    fn a_name_the_terminal_would_show_as_a_token_is_written_with_unicode_escapes() {
        let ident = |s: &str| Ident::from_catalog(s.into());
        assert_eq!(quote_visible(&ident("items")), "\"items\"");
        assert_eq!(quote_visible(&ident("Mixed \"Case\"")), "\"Mixed \"\"Case\"\"\"");
        assert_eq!(quote_visible(&ident("evil\u{1b}[2J")), "U&\"evil\\001B[2J\"");
        assert_eq!(quote_visible(&ident("a\nb\\0041\"c")), "U&\"a\\000Ab\\\\0041\"\"c\"");
        assert_eq!(quote_visible(&ident("rtl\u{202e}x")), "U&\"rtl\\202Ex\"");
        assert_eq!(qualified_visible(&ident("public"), &ident("t\u{7}")), "\"public\".U&\"t\\0007\"");
        // Its text holds nothing the terminal would show as a token.
        assert!(!quote_visible(&ident("x\u{1b}\u{9b}\u{2066}\r\t")).chars().any(crate::term::needs_token));
    }

    #[test]
    #[should_panic]
    fn an_empty_identifier_is_a_bug() {
        quote_ident(&Ident::from_catalog(String::new()));
    }

    #[test]
    fn own_names_must_be_plain() {
        assert_eq!(quote_own_name("chopmark_reader").unwrap(), "\"chopmark_reader\"");
        assert!(quote_own_name("Chopmark").is_err());
        assert!(quote_own_name("a\"b").is_err());
        assert!(quote_own_name("").is_err());
        assert!(quote_own_name("1abc").is_err());
        assert!(quote_own_name(&"a".repeat(64)).is_err());
    }

    #[test]
    fn literals_double_quotes_and_keep_backslashes() {
        assert_eq!(quote_literal("plain", true).unwrap(), "'plain'");
        assert_eq!(quote_literal("it's", true).unwrap(), "'it''s'");
        assert_eq!(quote_literal("'); DROP TABLE items; --", true).unwrap(), "'''); DROP TABLE items; --'");
        assert_eq!(quote_literal("back\\slash\\'", true).unwrap(), "'back\\slash\\'''");
        assert_eq!(quote_literal("", true).unwrap(), "''");
        assert_eq!(quote_literal("SCRAM-SHA-256$4096:c2FsdA==$a+b/c=:d+e/f=", true).unwrap(), "'SCRAM-SHA-256$4096:c2FsdA==$a+b/c=:d+e/f='");
    }

    #[test]
    fn literals_are_refused_without_standard_conforming_strings_or_with_nul() {
        assert!(quote_literal("x", false).is_err());
        assert!(quote_literal("a\0b", true).is_err());
    }
}
