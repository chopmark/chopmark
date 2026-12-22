// What Chopmark says when it refuses something the agent asked, and the small helpers
// every engine and the core use to say it (moved from preview.rs; plan step R1).

use serde_json::Value;

/// A proposal Chopmark refuses, with a reason meant for the agent and the person.
#[derive(Debug)]
pub struct Refusal(pub String);

impl From<String> for Refusal {
    fn from(s: String) -> Refusal {
        Refusal(s)
    }
}

pub const MAX_REASON_LENGTH: usize = 500;

fn js_length(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The reason for a change, as propose and propose_undo take it: text, not
/// empty, at most MAX_REASON_LENGTH characters (design section 17, finding 4).
pub fn parse_reason(reason: Option<&Value>) -> Result<String, Refusal> {
    let reason = match reason {
        Some(Value::String(r)) if !r.trim().is_empty() => r.clone(),
        _ => return Err(Refusal("Give one sentence of reason for the change.".into())),
    };
    if js_length(&reason) > MAX_REASON_LENGTH {
        return Err(Refusal(format!("The reason is longer than {MAX_REASON_LENGTH} characters; give one sentence.")));
    }
    Ok(reason)
}

/// A string as JSON shows it, for quoting agent text in messages.
pub fn json_string(s: &str) -> String {
    let mut out = String::new();
    crate::canonical::write_string(s, &mut out);
    out
}
