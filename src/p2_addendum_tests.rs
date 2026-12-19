// Addendum 1 of P2-rulings-postgres-0.4.0.md, A4: the rendering of a change's page takes a permit;
// at most two heavy renders run at once and the others wait their turn, with no error to the
// person. Written by the test author before the build. The builder adds the seam and declares this
// module in src/main.rs:
//
//     #[cfg(test)]
//     mod p2_addendum_tests;
//
// The seam, in src/util.rs (RULINGS-T12.md, Addendum 1, A4):
//
//     /// A change's page is a heavy render when its record on disk is at least this large.
//     pub const HEAVY_PAGE_RECORD: u64 = 256 * 1024;
//     /// At most this many heavy renders run at once.
//     pub const HEAVY_PAGE_RENDERS: usize = 2;
//     /// `off_runtime` for drawing a heavy page: it waits its turn, without holding a thread,
//     /// behind at most HEAVY_PAGE_RENDERS others; the person gets the page when its turn comes.
//     pub async fn page_heavy<R>(work: impl FnOnce() -> R) -> R
//
// and the change page's route (web.rs) draws a change whose record is at least HEAVY_PAGE_RECORD
// bytes through `page_heavy`. The live proof is PG-PA4-01 in conformance/test/value-limit.test.ts.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn a4_the_numbers_are_the_ruled_ones() {
    assert_eq!(crate::util::HEAVY_PAGE_RECORD, 256 * 1024);
    assert_eq!(crate::util::HEAVY_PAGE_RENDERS, 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a4_at_most_two_heavy_renders_run_at_once_and_every_one_gets_its_turn() {
    let now = Arc::new(AtomicUsize::new(0));
    let most = Arc::new(AtomicUsize::new(0));
    let mut tasks = Vec::new();
    for i in 0..8 {
        let (now, most) = (now.clone(), most.clone());
        tasks.push(tokio::spawn(async move {
            crate::util::page_heavy(move || {
                let n = now.fetch_add(1, Ordering::SeqCst) + 1;
                most.fetch_max(n, Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(60));
                now.fetch_sub(1, Ordering::SeqCst);
                i
            })
            .await
        }));
    }
    let mut answered = Vec::new();
    for t in tasks {
        answered.push(t.await.expect("each render ends with its page"));
    }
    answered.sort();
    assert_eq!(answered, (0..8).collect::<Vec<_>>(), "every render got its turn");
    assert_eq!(most.load(Ordering::SeqCst), 2, "at most two heavy renders at once, and two do run together");
}

#[test]
fn a4_the_change_page_draws_a_heavy_record_through_the_permit() {
    let web = include_str!("web.rs");
    let program = &web[..web.find("\n#[cfg(test)]\nmod tests").unwrap_or(web.len())];
    assert!(program.contains("page_heavy("), "web.rs draws no page through page_heavy");
    assert!(program.contains("HEAVY_PAGE_RECORD"), "web.rs does not decide what is heavy by HEAVY_PAGE_RECORD");
}
