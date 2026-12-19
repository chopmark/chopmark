// The review app's one stylesheet, its typefaces and its one script (design sections 24.2
// and 26.2).
//
// Every page carries the stylesheet in its one style element; the policy pins it by its hash.
// Its values come from the token sheet at its top, copied from the approved design, and a
// unit test reads the stylesheet and fails on any size, weight, line height, spacing or
// radius off that sheet; another computes the contrast of every text and control colour
// against the ground it sits on.
//
// The typefaces and the script are embedded in the binary and served from this same origin
// under a path with a hash of their content, without a session (they are not secret and the
// script holds no data). The typefaces are under the SIL Open Font License 1.1; the texts are
// in assets/fonts/.

use std::sync::OnceLock;

/// A typeface file: the name it is served under (with the first 12 hex digits of its
/// SHA-256), and its bytes.
pub struct Font {
    pub path: &'static str,
    pub bytes: &'static [u8],
}

/// Hanken Grotesk (variable weight, Latin) and Commit Mono 400, 500 and 600 (Latin).
pub const FONTS: [Font; 4] = [
    Font { path: "/fonts/hanken-grotesk-latin-wght-e9201eddf1d4.woff2", bytes: include_bytes!("../assets/fonts/hanken-grotesk-latin-wght-normal.woff2") },
    Font { path: "/fonts/commit-mono-latin-400-86132abb57fc.woff2", bytes: include_bytes!("../assets/fonts/commit-mono-latin-400-normal.woff2") },
    Font { path: "/fonts/commit-mono-latin-500-ff7e7c2446ed.woff2", bytes: include_bytes!("../assets/fonts/commit-mono-latin-500-normal.woff2") },
    Font { path: "/fonts/commit-mono-latin-600-48b706451277.woff2", bytes: include_bytes!("../assets/fonts/commit-mono-latin-600-normal.woff2") },
];

/// The typeface served at this path, if any.
pub fn font(path: &str) -> Option<&'static Font> {
    FONTS.iter().find(|f| f.path == path)
}

pub const CSS: &str = include_str!("../assets/app.css");

/// The one script (design section 26.9): static, no data, no secret.
pub const SCRIPT: &str = include_str!("../assets/app.js");

/// The base64 SHA-256 of the stylesheet, for the Content-Security-Policy header.
pub fn css_hash() -> &'static str {
    static HASH: OnceLock<String> = OnceLock::new();
    HASH.get_or_init(|| crate::util::base64_std(&crate::util::sha256(CSS.as_bytes())))
}

/// The script's integrity value, "sha256-<base64 of its SHA-256>", for the `integrity`
/// attribute of the one script element (design section 26.14, A1). The browser runs the file
/// only when its bytes have this hash, so a copy another program served on this port while
/// Chopmark was stopped, and that the browser kept, does not run in Chopmark's pages.
pub fn script_integrity() -> &'static str {
    static HASH: OnceLock<String> = OnceLock::new();
    HASH.get_or_init(|| format!("sha256-{}", crate::util::base64_std(&crate::util::sha256(SCRIPT.as_bytes()))))
}

/// Where the script is served: "/app-<first 12 hex digits of its SHA-256>.js", so a browser
/// can keep it, and the policy names this one path.
pub fn script_path() -> &'static str {
    static PATH: OnceLock<String> = OnceLock::new();
    PATH.get_or_init(|| format!("/app-{}.js", &crate::util::hex(&crate::util::sha256(SCRIPT.as_bytes()))[..12]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// The rules of the stylesheet as (selector, declarations), with @media wrappers
    /// flattened and @font-face and @keyframes blocks left out. Comments are not allowed in it.
    fn rules(css: &str) -> Vec<(String, Vec<(String, String)>)> {
        assert!(!css.contains("/*"), "the stylesheet holds no comments (it is sent on every page)");
        let mut out = Vec::new();
        let mut rest = css;
        loop {
            let open = rest.find('{');
            let close = rest.find('}');
            match (open, close) {
                (Some(o), c) if c.is_none_or(|c| o < c) => {
                    let head = rest[..o].trim().to_string();
                    rest = &rest[o + 1..];
                    if head.starts_with("@media") || head.starts_with("@supports") {
                        continue;
                    }
                    if head.starts_with("@keyframes") {
                        // Its blocks nest one level: skip to the brace that closes it.
                        let mut depth = 1;
                        let mut end = 0;
                        for (i, ch) in rest.char_indices() {
                            match ch {
                                '{' => depth += 1,
                                '}' => {
                                    depth -= 1;
                                    if depth == 0 {
                                        end = i;
                                        break;
                                    }
                                }
                                _ => {}
                            }
                        }
                        rest = &rest[end + 1..];
                        continue;
                    }
                    let end = rest.find('}').expect("closed rule");
                    let body = &rest[..end];
                    rest = &rest[end + 1..];
                    if head.starts_with("@font-face") {
                        continue;
                    }
                    let mut declarations = Vec::new();
                    for d in split_declarations(body) {
                        if let Some((p, v)) = d.split_once(':') {
                            declarations.push((p.trim().to_string(), v.trim().trim_end_matches("!important").trim().to_string()));
                        }
                    }
                    out.push((head, declarations));
                }
                (_, Some(c)) => rest = &rest[c + 1..],
                _ => break,
            }
        }
        out
    }

    /// Declarations split at semicolons that are not inside parentheses or quotes.
    fn split_declarations(body: &str) -> Vec<String> {
        let mut out = Vec::new();
        let (mut depth, mut quote, mut current) = (0, false, String::new());
        for c in body.chars() {
            match c {
                '"' => quote = !quote,
                '(' if !quote => depth += 1,
                ')' if !quote => depth -= 1,
                ';' if depth == 0 && !quote => {
                    out.push(std::mem::take(&mut current));
                    continue;
                }
                _ => {}
            }
            current.push(c);
        }
        if !current.trim().is_empty() {
            out.push(current);
        }
        out
    }

    /// Every custom property, with each value it is given anywhere (a media query redefines some).
    fn tokens(css: &str) -> HashMap<String, Vec<String>> {
        let mut out: HashMap<String, Vec<String>> = HashMap::new();
        for (_, declarations) in rules(css) {
            for (p, v) in declarations {
                if p.starts_with("--") {
                    out.entry(p).or_default().push(v);
                }
            }
        }
        out
    }

    /// A value with every var() replaced, once for each value the token can take. A var()
    /// with a fallback, var(--x,10px), is read as its token.
    fn resolve(value: &str, tokens: &HashMap<String, Vec<String>>) -> Vec<String> {
        let Some(at) = value.find("var(--") else { return vec![value.to_string()] };
        let end = at + value[at..].find(')').expect("closed var()");
        let inner = &value[at + 4..end];
        let name = inner.split(',').next().unwrap_or(inner);
        let Some(choices) = tokens.get(name) else { return vec![format!("{}{}", &value[..at], &value[end + 1..])] };
        choices.iter().flat_map(|c| resolve(&format!("{}{}{}", &value[..at], c, &value[end + 1..]), tokens)).collect()
    }

    // The token sheet of the approved design (design section 26.2): every size, line height,
    // weight, space and radius the stylesheet uses is one of these.
    const SIZES: [&str; 7] = ["11px", "12px", "13px", "14px", "16px", "20px", "22px"];
    const LINES: [&str; 5] = ["16px", "18px", "20px", "24px", "28px"];
    const WEIGHTS: [&str; 3] = ["400", "500", "600"];
    const SPACES: [&str; 12] = ["0", "2px", "4px", "6px", "8px", "10px", "12px", "16px", "20px", "24px", "32px", "40px"];
    const RADII: [&str; 8] = ["0", "4px", "6px", "8px", "10px", "14px", "999px", "50%"];

    /// Every declaration of a stylesheet whose size, weight, line height, letter spacing,
    /// margin, padding, gap or radius is not on the sheet.
    fn off_scale(css: &str) -> Vec<String> {
        let tokens = tokens(css);
        let mut wrong = Vec::new();
        for (selector, declarations) in rules(css) {
            for (property, raw) in &declarations {
                if property.starts_with("--") {
                    continue;
                }
                for value in resolve(raw, &tokens) {
                    let mut check = |what: &str, v: &str, ok: bool| {
                        if !ok {
                            wrong.push(format!("{selector} {{{property}:{raw}}}: {what} {v}"));
                        }
                    };
                    match property.as_str() {
                        "font-size" => check("size", &value, SIZES.contains(&value.as_str()) || value == "inherit"),
                        "line-height" => check("line height", &value, LINES.contains(&value.as_str()) || value == "inherit"),
                        "font-weight" => check("weight", &value, WEIGHTS.contains(&value.as_str()) || value == "inherit"),
                        "letter-spacing" => check("letter spacing", &value, ["0", "inherit", "-.005em", "-.01em", "-.015em", "-.018em"].contains(&value.as_str())),
                        p if p.starts_with("margin") || p.starts_with("padding") || p.ends_with("gap") => {
                            // calc(-1 * 8px) is a step of the sheet, negated; env() is the phone's safe area.
                            for v in value.replace("calc(", " ").replace(')', " ").replace("env(safe-area-inset-bottom", "").split_whitespace() {
                                let v = v.trim_start_matches('-');
                                // 60px is the phone's tab bar (--tabbar), which the main area clears.
                                if ["+", "*", "1", "auto", "60px"].contains(&v) {
                                    continue;
                                }
                                check("space", v, SPACES.contains(&v));
                            }
                        }
                        p if p.contains("radius") => {
                            for v in value.split_whitespace() {
                                check("radius", v, RADII.contains(&v));
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        wrong
    }

    #[test]
    fn the_stylesheet_uses_only_the_sizes_weights_spaces_and_radii_of_the_token_sheet() {
        // Design section 26.2: the token sheet of the approved design.
        let wrong = off_scale(CSS);
        assert!(wrong.is_empty(), "values off the sheet:\n{}", wrong.join("\n"));
        // The check finds what it is for.
        let bad = ":root{--x:15px}\n.a{font-size:var(--x)}\n.b{font-weight:700}\n.c{padding:0 5px}\n.d{border-radius:3px}\n.e{gap:7px}\n.f{line-height:1.5}\n.g{margin:calc(-1 * 9px)}";
        assert_eq!(off_scale(bad).len(), 7, "{:?}", off_scale(bad));
    }

    /// The relative luminance of an sRGB colour.
    fn luminance([r, g, b]: [f64; 3]) -> f64 {
        let c = |v: f64| {
            let v = v / 255.0;
            if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
        };
        0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b)
    }

    fn ratio(a: [f64; 3], b: [f64; 3]) -> f64 {
        let (x, y) = (luminance(a), luminance(b));
        (x.max(y) + 0.05) / (x.min(y) + 0.05)
    }

    /// A colour as the stylesheet writes it (#rrggbb, or rgba(r,g,b,a) laid over `ground`).
    fn colour(text: &str, ground: [f64; 3]) -> [f64; 3] {
        if let Some(hex) = text.strip_prefix('#') {
            let n = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).unwrap() as f64;
            return [n(0), n(2), n(4)];
        }
        let inner = text.strip_prefix("rgba(").and_then(|t| t.strip_suffix(')')).unwrap_or_else(|| panic!("colour {text}"));
        let v: Vec<f64> = inner.split(',').map(|x| x.trim().parse().unwrap()).collect();
        [0, 1, 2].map(|i| v[i] * v[3] + ground[i] * (1.0 - v[3]))
    }

    /// (foreground, ground, what the ground is laid over when it is translucent, ratio): every
    /// text colour on every surface it is used on, the light buttons, the chips, and the
    /// borders and rings that must show (3:1).
    const PAIRS: &[(&str, &str, &str, f64)] = &[
        ("--text", "--bg", "--bg", 4.5),
        ("--text", "--pane", "--pane", 4.5),
        ("--text", "--raise", "--raise", 4.5),
        ("--text", "--raise-2", "--raise-2", 4.5),
        ("--text", "--card", "--card", 4.5),
        ("--text", "--toast", "--toast", 4.5),
        ("--text-2", "--bg", "--bg", 4.5),
        ("--text-2", "--pane", "--pane", 4.5),
        ("--text-2", "--raise", "--raise", 4.5),
        ("--text-2", "--raise-2", "--raise-2", 4.5),
        ("--text-2", "--card", "--card", 4.5),
        ("--text-2", "--toast", "--toast", 4.5),
        ("--text-3", "--bg", "--bg", 4.5),
        ("--text-3", "--pane", "--pane", 4.5),
        ("--text-3", "--raise", "--raise", 4.5),
        ("--text-3", "--raise-2", "--raise-2", 4.5),
        ("--text-3", "--card", "--card", 4.5),
        ("--text-3", "--toast", "--toast", 4.5),
        ("--text-3", "--hover-2", "--hover-2", 4.5),
        ("--green", "--green-bg", "--pane", 4.5),
        ("--green", "--green-bg", "--bg", 4.5),
        ("--green", "--pane", "--pane", 4.5),
        ("--red", "--red-bg", "--pane", 4.5),
        ("--red", "--red-bg", "--bg", 4.5),
        ("--red", "--pane", "--pane", 4.5),
        ("--red-soft", "--red-bg", "--pane", 4.5),
        ("--amber", "--amber-bg", "--pane", 4.5),
        ("--amber", "--amber-tint", "--pane", 4.5),
        ("--amber", "--bg", "--bg", 4.5),
        ("--ink", "--text", "--text", 4.5),
        ("--ink-2", "--text", "--text", 4.5),
        ("--red-ink", "--red", "--red", 4.5),
        ("--red-ink-2", "--red", "--red", 4.5),
        ("--field-line", "--bg", "--bg", 3.0),
        ("--field-line", "--card", "--card", 3.0),
        ("--switch-ring", "--raise", "--raise", 3.0),
        ("--switch-ring", "--pane", "--pane", 3.0),
        ("--focus", "--pane", "--pane", 3.0),
        ("--focus", "--bg", "--bg", 3.0),
        ("--focus", "--card", "--card", 3.0),
        ("--strike", "--red-bg", "--pane", 3.0),
        // The Setup pages (design section 26.13): a string in the settings to copy, a
        // read-only table's chip and its tinted row, on the tables' ground.
        ("--code-str", "--raise", "--raise", 4.5),
        ("--amber", "--amber-bg", "--bg", 4.5),
        ("--text-2", "--amber-tint", "--bg", 4.5),
        ("--text", "--amber-tint", "--bg", 4.5),
    ];

    #[test]
    fn every_text_and_control_colour_has_the_contrast_it_needs_on_its_ground() {
        // WCAG 2.2 AA: 4.5:1 for text, 3:1 for fields, switches, the focus ring and the strike
        // line (design section 26.2, and the accessibility review's first requirement).
        let tokens = tokens(CSS);
        let first = |name: &str| tokens.get(name).unwrap_or_else(|| panic!("{name} is not defined"))[0].clone();
        let mut failures = Vec::new();
        for (fg, ground, under, min) in PAIRS {
            let base = colour(&first(under), [0.0; 3]);
            let g = colour(&first(ground), base);
            let f = colour(&first(fg), g);
            let r = ratio(f, g);
            if r + 1e-9 < *min {
                failures.push(format!("{fg} on {ground} over {under}: {r:.2}, needs {min}"));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
        assert!((ratio([0.0; 3], [255.0; 3]) - 21.0).abs() < 1e-9);
        // Every colour given to text is one the list above checks.
        let listed: Vec<&str> = PAIRS.iter().map(|p| p.0).collect();
        let mut unlisted = Vec::new();
        for (selector, declarations) in rules(CSS) {
            for (property, value) in &declarations {
                if property != "color" {
                    continue;
                }
                for token in value.split("var(").skip(1).map(|t| &t[..t.find(')').unwrap()]) {
                    if !listed.contains(&token) && !["--white", "--seal-1"].contains(&token) {
                        unlisted.push(format!("{selector} {{{property}:{value}}}"));
                    }
                }
            }
        }
        assert!(unlisted.is_empty(), "text colours the contrast list does not check:\n{}", unlisted.join("\n"));
    }

    /// The selectors of every element that shows a database value or a name: every code
    /// element, `.v` (the agent's reason, the person's message) and `.name` (design section 24.12).
    const VALUE_SELECTORS: [&str; 3] = ["code", ".v", ".name"];

    /// Whether a selector's last compound part applies to one of the value selectors.
    fn targets_values(selector: &str) -> bool {
        selector.split(',').any(|part| {
            let last = part.trim().rsplit([' ', '>', '+', '~']).next().unwrap_or("");
            if last.contains("::") {
                return false;
            }
            let compound = last.split([':', '[']).next().unwrap_or("");
            let mut parts = compound.split('.');
            let element = parts.next().unwrap_or("");
            let classes: Vec<&str> = parts.collect();
            VALUE_SELECTORS.iter().any(|v| match v.strip_prefix('.') {
                Some(class) => classes.contains(&class),
                None => element == *v,
            })
        })
    }

    #[test]
    fn every_value_keeps_its_white_space_in_every_view() {
        // Design section 24.12: two spaces, a tab or a line break inside a value are shown as
        // they are, so no rule may collapse them on an element that shows a value or a name.
        let all = rules(CSS);
        for v in VALUE_SELECTORS {
            let kept = all.iter().any(|(selector, declarations)| {
                selector.split(',').any(|p| p.trim() == v)
                    && declarations.iter().any(|(p, x)| p == "white-space" && x == "pre-wrap")
                    && declarations.iter().any(|(p, x)| p == "overflow-wrap" && x == "anywhere")
            });
            assert!(kept, "no rule gives {v} white-space:pre-wrap and overflow-wrap:anywhere");
        }
        for (selector, declarations) in &all {
            for (p, x) in declarations {
                if p == "white-space" && targets_values(selector) {
                    assert!(x == "pre-wrap" || x == "pre", "{selector} sets white-space:{x} on a value");
                }
            }
        }
    }

    /// The rules inside one @media block, as written.
    fn block(css: &str, head: &str) -> String {
        let at = css.find(head).unwrap_or_else(|| panic!("no {head}"));
        let rest = &css[at..];
        rest[..rest.find("\n}\n").expect("closed")].to_string()
    }

    #[test]
    fn the_stylesheet_has_the_rules_the_markup_relies_on() {
        // Design section 26.2: what the markup cannot say for itself.
        let all = rules(CSS);
        let has = |selector: &str, property: &str, value: &str| all.iter().any(|(s, d)| s == selector && d.iter().any(|(p, v)| p == property && v == value));
        // The token sheet is the mock's: its first rule, with the values the build is held to.
        assert!(CSS.contains(":root{color-scheme:dark;--bg:#09090B;--pane:#0D0D10;--raise:#131317;--raise-2:#1A1A1F;"));
        assert!(CSS.contains("--side:224px;--list:368px;--gx:32px;--content:1240px;--tabbar:60px;"));
        // The token holds the characters, hidden; the stylesheet draws its label.
        assert!(has(".tok[data-u]::after", "content", "attr(data-u)"));
        assert!(has("code.null::before", "content", "\"null\"") && has("code.empty::before", "content", "\"empty text\""));
        // Null and empty text are code elements, not the empty states of a pane.
        assert!(!all.iter().any(|(s, _)| s.split(',').any(|p| p.trim() == ".empty")), "the empty state is div.empty, never every .empty");
        // A long value's preview hides while its disclosure is open.
        assert!(has(":has(> details.more[open])>code.cut", "display", "none"));
        // The script's elements are hidden until it runs; kbd hints too.
        assert!(has("[hidden]", "display", "none"));
        assert!(has("html:not(.js) kbd.k1", "display", "none"));
        // Reduced motion, forced colours and more contrast (the accessibility review, item 10).
        let reduced = block(CSS, "@media (prefers-reduced-motion:reduce){");
        assert!(reduced.contains("animation:none") && reduced.contains("transition:none") && reduced.contains(".cd{display:none}"));
        assert!(CSS.contains("@media (prefers-contrast:more){\n :root{--line-2:#6B6B76}\n}"));
        let forced = block(CSS, "@media (forced-colors:active){");
        assert!(forced.contains("td.flag,"), "a flagged cell");
        assert!(CSS.contains(" .item[aria-current=true]{outline:2px solid Highlight;outline-offset:-2px}"), "the selected item without the script");
        // The phone: the sidebar is a tab bar and a change's rows are cards.
        let phones: Vec<&str> = CSS.split("@media (max-width:760px){").skip(1).map(|b| &b[..b.find("\n}\n").unwrap_or(b.len())]).collect();
        let phone = phones.concat();
        assert!(phone.contains(" .side{position:fixed;"));
        assert!(phone.contains(" table.diff thead{display:none}"));
        assert!(phone.contains(" .split.show-detail .list-pane{display:none}"));
    }

    /// The rules that may cut text with an ellipsis (design section 26.14, C9 and E1): list
    /// items (the table's name, the reason, the notes), a pane header's own words and the
    /// label value of a phone's card. Each has the whole text one step away (the change
    /// itself, or the cell). The Agent page's lines of calls wrap since phase 2 (accessibility
    /// F7), so they are off the list.
    const MAY_CUT: [&str; 5] = [".ph-t", ".i-tbl", ".i-l2", ".i-l3 .mono,.i-note", ".diff td.lbl"];

    #[test]
    fn a_name_a_decision_rests_on_is_never_cut() {
        // Design sections 24.13 (AR4) and 26.14 (C9, E1): column names in the table's header
        // and in the facts, the table's name in the title, the flagged values' places, and the
        // database's name and address anywhere wrap; nothing but MAY_CUT ends in an ellipsis.
        let all = rules(CSS);
        let cut: Vec<&str> = all.iter().filter(|(_, d)| d.iter().any(|(p, v)| p == "text-overflow" && v == "ellipsis")).map(|(s, _)| s.as_str()).collect();
        for selector in &cut {
            assert!(MAY_CUT.contains(selector), "{selector} cuts its text with an ellipsis");
        }
        // The old test at full strength over everything else: once the allowed rules are taken
        // out, the stylesheet holds no ellipsis at all.
        let mut rest = CSS.to_string();
        for selector in MAY_CUT {
            while let Some(at) = rest.find(&format!("{selector}{{")) {
                let end = at + rest[at..].find('}').expect("closed");
                rest.replace_range(at..=end, "");
            }
        }
        assert!(!rest.contains("text-overflow:ellipsis") && !rest.contains("text-overflow: ellipsis"), "an ellipsis outside the allowed rules");
        // No rule keeps a name or the database's text on one line.
        for (selector, declarations) in &all {
            for part in selector.split(',').map(str::trim) {
                if [".th-n .name", ".ct .name", ".f-where .name", ".ws-n .v", ".ws-n", ".ws-s", ".sa-n", ".d-title", ".d-title .mono", ".sysbar span", ".decide-info .one", ".chip.col>.ct", ".fact-v.chips .chip.col"].contains(&part) {
                    assert!(!declarations.iter().any(|(p, v)| p == "white-space" && (v == "pre" || v == "nowrap")), "{selector} keeps {part} on one line");
                }
            }
        }
        let has = |selector: &str, property: &str, value: &str| all.iter().any(|(s, d)| s == selector && d.iter().any(|(p, v)| p == property && v == value));
        for selector in [".diff th .th-n", ".chip.col>.ct", ".f-where", ".decide-info .one", ".ws-n", ".ws-s", ".d-title"] {
            assert!(has(selector, "overflow-wrap", "anywhere"), "{selector} wraps");
        }
        assert!(has(".fact-v.chips .chip.col", "white-space", "normal") && has(".fact-v.chips .chip.col", "height", "auto"), "a column's chip in the facts grows");
        assert!(has(".sysbar span", "white-space", "normal"));
        // The check finds what it is for.
        assert!(!MAY_CUT.contains(&".diff th .th-n") && !MAY_CUT.contains(&".chip.col>.ct"));
        // The Agent page's lines of calls wrap (accessibility F7, craft M2).
        assert!(has(".feed-row .x", "overflow-wrap", "anywhere") && !MAY_CUT.contains(&".feed-row .x"));
    }

    /// The declarations of every rule inside the blocks of one @media head, as one text.
    fn media(css: &str, head: &str) -> String {
        css.split(head).skip(1).map(|b| &b[..b.find("\n}\n").unwrap_or(b.len())]).collect::<Vec<_>>().concat()
    }

    #[test]
    fn what_was_broken_in_use_is_placed_and_hidden_where_the_design_says() {
        // Design section 26.14, phase 2: the shortcuts panel inside the window (craft M1,
        // walk-through B1, accessibility F1), toasts in the list pane (craft M5), the Agent page
        // and the first run on a phone (craft M2, walk-through B2), and no switch for columns
        // where cards replace the table (craft S12).
        let all = rules(CSS);
        let has = |selector: &str, property: &str, value: &str| all.iter().any(|(s, d)| s == selector && d.iter().any(|(p, v)| p == property && v == value));
        assert!(has(".kbd-panel", "left", "calc(var(--side) + var(--s-8))") && has(".kbd-panel", "bottom", "calc(var(--h-40) + var(--s-8))"), "above the list's footer, as the mock places it");
        assert!(has(".kbd-panel", "overflow-y", "auto") && has(".kbd-panel", "max-height", "calc(100dvh - var(--s-32))"), "never taller than the window");
        let phone = media(CSS, "@media (max-width:760px){");
        assert!(phone.contains(" .kbd-panel{left:50%;top:50%;bottom:auto;transform:translate(-50%,-50%);"), "in the middle of a phone's screen");
        assert!(has(".list-pane", "position", "relative") && has(".list-pane>.toasts", "position", "absolute") && has(".list-pane>.toasts", "left", "var(--s-12)") && has(".list-pane>.toasts", "right", "var(--s-12)"));
        assert!(has(".list-pane:has(>.list-foot:not([hidden]))>.toasts", "bottom", "calc(var(--h-40) + var(--s-12))"), "above the footer");
        assert!(has(".page-toasts", "left", "calc(var(--side) + var(--s-16))"), "past the sidebar");
        assert!(has(".toast .tx>span span", "display", "inline"), "the agent's name stays in its sentence");
        assert!(media(CSS, "@media (max-width:1180px){").contains(" .cols2.even{grid-template-columns:minmax(0,1fr)}"), "the Agent page stacks");
        assert!(phone.contains(" .sec-h .toggle[data-act=only]{display:none}"));
        assert!(phone.contains(" .split.first-run .detail-pane{display:flex;flex:none}") && phone.contains(" .split.first-run{display:flex;flex-direction:column;overflow-y:auto}"));
        // The keys' hints go with the keys (walk-through F18); copy answers in place (craft S11).
        assert!(has("html.no-keys .list-foot .fk", "display", "none"));
        assert!(has(".copied .c-to", "display", "none") && has(".btn .c-done,.icon-btn .c-done", "display", "none"));
        // The key column fits its values (craft S1); a field that is off is neutral (S4).
        assert!(has("table.diff:not(.wide) th.k,.tw.only th.k", "width", "1%"), "also when changed columns only leaves a wide table few columns");
        assert!(has(".u-field.err.off,.pass.err.off,.rej-pass .pass.err.off", "border-color", "var(--field-line)"));
    }

    #[test]
    fn a_box_of_agent_or_database_text_clips_what_it_draws_and_isolates_its_direction() {
        // Design section 26.14, C3: combining marks cannot paint over Chopmark's own words, and
        // a direction-changing character cannot reorder the text around a name or a value.
        let all = rules(CSS);
        let clipped = |part: &str| all.iter().any(|(s, d)| s.split(',').any(|p| p.trim() == part) && d.iter().any(|(p, v)| p == "overflow" && v == "hidden"));
        for part in [".r-text", ".msgbox>span", ".reason-code", ".d-title", ".d-sub", ".d-meta", ".tl-x", ".f-where", ".f-what", ".kv dd", ".ws-t", ".sa-t", ".toast .tx", ".sysbar>span", ".banner>div>p", ".decide-info .one", ".same p", ".rc-sub", ".chip.col", ".th-n", ".i-l2", ".i-tbl", ".tw"] {
            assert!(clipped(part) || (part == ".tw" && all.iter().any(|(s, d)| s == ".tw" && d.iter().any(|(p, v)| p == "overflow" && v == "auto"))), "{part} does not clip");
        }
        let isolated = |part: &str| all.iter().any(|(s, d)| s.split(',').any(|p| p.trim() == part) && d.iter().any(|(p, v)| p == "unicode-bidi" && v == "isolate"));
        for part in [".name", ".v", ".an", "code", ".rd>span"] {
            assert!(isolated(part), "{part} is not isolated");
        }
    }

    #[test]
    fn the_typefaces_and_the_script_are_served_under_a_hash_of_their_content() {
        for f in &FONTS {
            let hash = crate::util::hex(&crate::util::sha256(f.bytes));
            assert!(f.path.ends_with(&format!("-{}.woff2", &hash[..12])), "{} has the hash {}", f.path, &hash[..12]);
            assert!(CSS.contains(&format!("url(\"{}\")", f.path)), "the stylesheet names {}", f.path);
            assert_eq!(&f.bytes[..4], b"wOF2");
        }
        assert!(font("/fonts/nothing.woff2").is_none());
        let hash = crate::util::hex(&crate::util::sha256(SCRIPT.as_bytes()));
        assert_eq!(script_path(), format!("/app-{}.js", &hash[..12]));
        // The integrity value is the whole SHA-256 of the same bytes, in base64 (design
        // section 26.14, A1).
        let integrity = script_integrity().strip_prefix("sha256-").expect("sha256-");
        assert_eq!(crate::util::base64_std_decode(integrity).expect("base64"), crate::util::sha256(SCRIPT.as_bytes()).to_vec());
        assert_eq!(integrity.len(), 44);
        assert!(!CSS.contains("url(\"http") && !CSS.contains("url(http") && !CSS.contains("data:"), "nothing from elsewhere, no data URI");
    }

    #[test]
    fn the_script_never_touches_the_passphrase_and_builds_no_markup() {
        // Design sections 26.9 and 26.14 (B4). The script may read no field's value, post
        // nothing, build no markup from strings, run no string as code, never rewrite a link or
        // a form, go nowhere but this origin, and keep nothing but two choices. A text scan
        // cannot see through an alias (`var w = window; w[k]`), a member name built at run
        // time, or what a key listener keeps; the browser walks and the integrity attribute
        // cover what it cannot (design section 26.14).
        let code: String = SCRIPT.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
        // One list, shared with conformance/test/app-script.test.ts so the two scans cannot
        // drift apart (audit E25): a field's value by any spelling a scan can see, and the
        // ways to send a form; markup from strings, and strings as code; other methods,
        // requests, channels and places, an image's address included; other storage;
        // computed access to the global objects, and rewriting a link, a form or a field.
        let shared: serde_json::Value = serde_json::from_str(include_str!("../conformance/test/helpers/script-guard.json")).expect("the shared list");
        let banned: Vec<&str> = shared["banned"].as_array().expect("banned").iter().map(|b| b.as_str().expect("text")).collect();
        for must in [".value", "['value']", ".submit(", "innerHTML", "method", "'POST'", "WebSocket", "window.open", "location.assign", ".src =", "new Image", "sessionStorage", "globalThis", "setAttribute('href'"] {
            assert!(banned.contains(&must), "the shared list lost {must}");
        }
        assert!(banned.len() >= 75, "{} entries", banned.len());
        for banned in banned {
            assert!(!code.contains(banned), "the script holds {banned}");
        }
        // The word passphrase is said to the person, in one sentence, and is never a selector
        // or a name the script reads (audit E, section 5).
        assert_eq!(code.matches("passphrase").count(), 2);
        assert_eq!(code.matches("'You can try the passphrase again.'").count(), 2);
        // A link is never rewritten: the only address assigned is the page's own, for a load the
        // person started, in two places, both the address it asked for.
        assert_eq!(code.matches(".href =").count(), 2, "only location.href");
        assert_eq!(code.matches("location.href = url.href;").count(), 2);
        // It reads the type of a field only to enable or focus it after a wait.
        assert_eq!(code.matches("input[type=password]").count(), 2, "only to enable or focus the field");
        // It reads one attribute named value: the anti-forgery token's, to compare answers.
        assert_eq!(code.matches("getAttribute('value')").count(), 1);
        assert!(code.contains("var input = d.querySelector('input[name=csrf]');\n    return input ? input.getAttribute('value') : null;"));
        // Markup comes only from the server's answers, parsed once: the text of a response to
        // the one fetch, after its status, address and type were checked.
        assert_eq!(code.matches("DOMParser").count(), 1);
        assert_eq!(code.matches("parseFromString").count(), 1);
        assert!(code.contains(
            "if (!r.ok || r.redirected || (r.headers.get('Content-Type') || '').indexOf('text/html') !== 0) throw new Error('page');\n    return r.text().then(function (text) {\n      return new DOMParser().parseFromString(text, 'text/html');"
        ));
        // The second guard on Copy (design section 26.14, B3): what reaches the clipboard passes
        // through `plain`, which writes control, hidden and direction-changing characters as
        // tokens, line breaks aside. Whether it runs is for a browser to see.
        assert!(code.contains("var text = plain(button.getAttribute('data-copy'));"));
        assert!(code.contains(
            "function plain(text) {\n    return text.replace(/[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb]|[\\u{e0000}-\\u{e007f}]/gu"
        ));
        assert_eq!(code.matches("getAttribute('data-copy')").count(), 1, "Copy reads its text in one place");
        // A form is submitted only by the browser, and once by Ctrl or Cmd+Enter in the message box.
        assert_eq!(code.matches("requestSubmit").count(), 2);
        // Two keys in localStorage, and no other.
        let keys: Vec<&str> = code.match_indices("'chopmark.").map(|(i, _)| &code[i + 1..i + 1 + code[i + 1..].find('\'').unwrap()]).collect();
        let mut unique = keys.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique, ["chopmark.autoMove", "chopmark.shortcuts"]);
        assert_eq!(code.matches("localStorage").count(), 2, "one read and one write");
        // It fetches only same-origin pages, as the session, in one place: a GET with a
        // controller and a time limit. `fetch` is never held under another name.
        assert_eq!(code.matches("fetch").count(), 1, "one use of fetch, as a call");
        let at = code.find("fetch(").expect("one fetch");
        let call = &code[at..at + code[at..].find(")\n").unwrap_or(200).min(200)];
        assert!(call.contains("credentials: 'same-origin'") && call.contains("signal: ctrl.signal") && call.starts_with("fetch(url.href,"), "{call}");
        assert!(code.contains("if (url.origin !== location.origin) return Promise.reject(new Error('origin'));"));
        // The rules of design section 26.14: answers in the background carry this page's token,
        // a bar alone goes only under a pane of its change, every swap is checked, and the
        // guard stops a form whose change is not the pane's.
        assert!(code.contains("if (!sameSession(next)) throw new Error('foreign');"));
        assert!(code.contains("var barOnly = how.mode && asked && asked === shown && nextId === shown"));
        assert!(code.contains("if (!shown || form.getAttribute('data-id') !== shown || submitting) {"));
        assert!(code.matches("holds()").count() >= 5, "checked after every kind of swap");
        assert!(code.contains("if (pageKey() === lastPage) return;"), "a change of the hash alone loads nothing");
        // Phase 2 (design section 26.14): the countdown is said once with the outcome, and its
        // pause once; the panel makes the page behind it inert; toasts kept for after a move go
        // into the new page's own place for them.
        assert!(code.contains("var COUNTING = ' Next change in 5 seconds. Press Escape to stay.';"));
        assert!(code.contains("if (paused && !told) {") && code.contains("say('Paused. The next change waits while you are here.');"));
        assert!(code.contains("if (app) app.inert = true;") && code.contains("if (app) app.inert = false;"));
        assert!(code.contains("if (box && t.parentNode !== box) box.appendChild(t);"));
        assert_eq!(code.matches("say(words + (counting ? COUNTING : ''))").count(), 1, "said once, with the outcome");
    }

    #[test]
    fn the_style_hash_is_stable() {
        assert_eq!(css_hash().len(), 44);
        assert!(css_hash().ends_with('='));
    }
}
