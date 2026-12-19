// OP_MSG framing as pure functions (engines plan 7.11; MongoDB's wire protocol,
// manual/reference/mongodb-wire-protocol/). The wire client (a later job) reads the 16-byte
// header, asks `frame_length` how much more to read (refused before anything is
// allocated), reads exactly that, and hands the frame to `decode_reply`.
//
// A request is one body section (kind 0) with no flags: no checksum, no moreToCome, no
// exhaustAllowed, no document sequences.
//
// A reply is taken only when it is exactly what such a request gets back:
//   - its messageLength agrees with the frame and is within the caller's budget and
//     MongoDB's own 48,000,000-byte maximum; it is never less than the smallest reply (a
//     header, flags, one section kind and a 5-byte document);
//   - its opCode is OP_MSG (2013); OP_REPLY, OP_COMPRESSED and every other code are refused;
//   - its responseTo is the requestID Chopmark sent;
//   - its flagBits are all zero: checksumPresent (Chopmark does not verify CRC-32C, so a
//     checksum is refused rather than skipped; plan 7.11, ASSUMPTIONS.md P7), moreToCome
//     and exhaustAllowed (Chopmark never asked for more replies), and every bit MongoDB has
//     not defined, required or optional;
//   - it holds exactly one section, of kind 0, whose document fills the rest of the frame:
//     no document sequence (kind 1), no other kind, no second body, no byte after it;
//   - the body is BSON the reader takes (bson.rs), allowing a few levels more than a stored
//     document, since the reply wraps stored documents (cursor.firstBatch[i]).

use crate::engine::documents::bson;

/// OP_MSG's opCode.
pub const OP_MSG: i32 = 2013;
/// MongoDB's maxMessageSizeBytes: no frame is ever longer.
pub const MOST_BYTES: usize = 48_000_000;
/// A header (16), flags (4), a section kind (1), the smallest document (5).
pub const LEAST_BYTES: usize = 26;
/// How many levels a reply may wrap around a stored document (a cursor's batch in a reply
/// is three levels down).
pub const REPLY_NESTING: usize = 8;

/// A request: header, no flags, one body section.
pub fn encode(request_id: i32, body: &[u8]) -> Vec<u8> {
    let len = 16 + 4 + 1 + body.len();
    let mut out = Vec::with_capacity(len);
    out.extend_from_slice(&(len as i32).to_le_bytes());
    out.extend_from_slice(&request_id.to_le_bytes());
    out.extend_from_slice(&0i32.to_le_bytes());
    out.extend_from_slice(&OP_MSG.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.push(0);
    out.extend_from_slice(body);
    out
}

/// The whole frame's length from its header, or a refusal, before anything else is read
/// or allocated (R50).
pub fn frame_length(header: &[u8; 16], budget: usize) -> Result<usize, String> {
    let len = i32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let op = i32::from_le_bytes([header[12], header[13], header[14], header[15]]);
    if op != OP_MSG {
        return Err(format!(
            "The server answered with opCode {op}, not OP_MSG ({OP_MSG}); Chopmark reads only OP_MSG replies (no compression, no legacy replies) and closed the connection."
        ));
    }
    let most = budget.min(MOST_BYTES);
    if len < LEAST_BYTES as i32 || len as usize > most {
        return Err(format!(
            "The server's reply says it is {len} bytes long; Chopmark reads replies of {LEAST_BYTES} to {most} bytes, and closed the connection."
        ));
    }
    Ok(len as usize)
}

/// The body of a reply to `request_id`, or a refusal (R51, R52).
pub fn decode_reply(frame: &[u8], request_id: i32, budget: usize) -> Result<Vec<u8>, String> {
    let closed = |why: String| Err(format!("{why}; Chopmark closed the connection."));
    let Some(header) = frame.get(..16).and_then(|h| <&[u8; 16]>::try_from(h).ok()) else {
        return closed("The server's reply is shorter than a message header".into());
    };
    let len = frame_length(header, budget)?;
    if len != frame.len() {
        return closed(format!("The server's reply says it is {len} bytes long but is {}", frame.len()));
    }
    let response_to = i32::from_le_bytes([frame[8], frame[9], frame[10], frame[11]]);
    if response_to != request_id {
        return closed(format!("The server's reply answers request {response_to}, not the request {request_id} Chopmark sent"));
    }
    let flags = u32::from_le_bytes([frame[16], frame[17], frame[18], frame[19]]);
    if flags != 0 {
        let mut named = Vec::new();
        if flags & 1 != 0 {
            named.push("checksumPresent");
        }
        if flags & 2 != 0 {
            named.push("moreToCome");
        }
        if flags & (1 << 16) != 0 {
            named.push("exhaustAllowed");
        }
        if flags & !(1 | 2 | (1 << 16)) != 0 {
            named.push("a flag MongoDB does not define");
        }
        return closed(format!("The server's reply sets {} (flagBits 0x{flags:08x}), which Chopmark never asked for", named.join(" and ")));
    }
    match frame[20] {
        0 => {}
        1 => return closed("The server's reply holds a document sequence (section kind 1), which Chopmark never asked for".into()),
        kind => return closed(format!("The server's reply holds a section of kind {kind}, which Chopmark does not read")),
    }
    let body = &frame[21..];
    if body.len() < 5 {
        return closed("The server's reply holds a body cut short".into());
    }
    let declared = i32::from_le_bytes([body[0], body[1], body[2], body[3]]);
    if declared < 5 || declared as usize != body.len() {
        return closed(format!(
            "The server's reply holds a body of {declared} bytes where {} remain (a second section, bytes after the body, or a body cut short)",
            body.len()
        ));
    }
    bson::check_with(body, budget, bson::MAX_DEPTH + REPLY_NESTING).map_err(|e| format!("The server's reply is {e}; Chopmark closed the connection."))?;
    Ok(body.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(response_to: i32, flags: u32, rest: &[u8]) -> Vec<u8> {
        let mut f = ((20 + rest.len()) as i32).to_le_bytes().to_vec();
        f.extend(1i32.to_le_bytes());
        f.extend(response_to.to_le_bytes());
        f.extend(OP_MSG.to_le_bytes());
        f.extend(flags.to_le_bytes());
        f.extend(rest);
        f
    }

    const OK: [u8; 17] = [17, 0, 0, 0, 1, b'o', b'k', 0, 0, 0, 0, 0, 0, 0, 0xf0, 0x3f, 0];

    #[test]
    fn each_refusal_says_what_was_wrong() {
        let body = [&[0u8][..], &OK].concat();
        assert_eq!(decode_reply(&reply(3, 0, &body), 3, 1000).unwrap(), OK.to_vec());
        for (frame, says) in [
            (reply(3, 1 << 16 | 2, &body), "moreToCome and exhaustAllowed"),
            (reply(3, 1 << 30, &body), "a flag MongoDB does not define"),
            (reply(4, 0, &body), "answers request 4, not the request 3"),
            (reply(3, 0, &[&[1u8][..], &OK].concat()), "document sequence"),
            (reply(3, 0, &[&[7u8][..], &OK].concat()), "kind 7"),
            (reply(3, 0, &[&body[..], &[0, 0, 0, 0, 0]].concat()), "where 22 remain"),
            (body[..10].to_vec(), "shorter than a message header"),
        ] {
            let e = decode_reply(&frame, 3, 1000).unwrap_err();
            assert!(e.contains(says), "{e}");
        }
        let mut header = [0u8; 16];
        header[12..].copy_from_slice(&1i32.to_le_bytes());
        assert!(frame_length(&header, 100).unwrap_err().contains("opCode 1"));
        header[12..].copy_from_slice(&OP_MSG.to_le_bytes());
        header[..4].copy_from_slice(&100_000_000i32.to_le_bytes());
        assert!(frame_length(&header, usize::MAX).unwrap_err().contains("to 48000000 bytes"), "MongoDB's own maximum holds whatever the budget");
    }

    #[test]
    fn a_reply_may_wrap_stored_documents_a_few_levels_down() {
        let mut deep = vec![12, 0, 0, 0, 0x10, b'x', 0, 1, 0, 0, 0, 0];
        for _ in 0..bson::MAX_DEPTH + 3 {
            let mut d = ((deep.len() + 8) as i32).to_le_bytes().to_vec();
            d.extend([3, b'a', 0]);
            d.extend(&deep);
            d.push(0);
            deep = d;
        }
        let frame = reply(3, 0, &[&[0u8][..], &deep].concat());
        assert!(decode_reply(&frame, 3, 1 << 20).is_ok());
    }

    #[test]
    fn fuzz_mutated_replies_never_panic() {
        let body = [&[0u8][..], &OK].concat();
        let base = reply(3, 0, &body);
        let mut x: u64 = 0x0BAD_5EED_1234_ABCD;
        for _ in 0..50_000 {
            let mut f = base.clone();
            for _ in 0..1 + (x % 3) {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                let at = (x as usize) % f.len();
                f[at] = (x >> 32) as u8;
            }
            if x % 7 == 0 {
                f.truncate((x as usize >> 8) % f.len());
            }
            if let Ok(b) = decode_reply(&f, 3, 1000) {
                assert_eq!(&b[..], &f[21..]);
            }
            if f.len() >= 16 {
                let _ = frame_length(f[..16].try_into().unwrap(), 1000);
            }
        }
    }
}
