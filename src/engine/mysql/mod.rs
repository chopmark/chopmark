// The MySQL engine (plan section 6), behind the cargo feature `mysql`.
//
// The client (url.rs, auth.rs, wire.rs, tls.rs) speaks MySQL's protocol and nothing more;
// the adapter on top of it (every other file here) decides what Chopmark sends and what it
// concludes. Only plain InnoDB tables are changed, by updates of columns that are part of no
// index and by inserts; deletes and updates of indexed columns are refused at describe,
// propose and apply (plan 6.1, open decision 2), because MySQL hides from Chopmark's
// accounts the foreign keys of tables they were not given.

// The client is a protocol library: what of it the adapter does not call yet is kept.
#[allow(dead_code)]
pub mod auth;
#[allow(dead_code)]
pub mod tls;
#[allow(dead_code)]
pub mod url;
#[allow(dead_code)]
pub mod wire;

pub mod apply;
pub mod catalog;
pub mod conn;
pub mod describe;
pub mod engine;
pub mod grants;
pub mod init;
pub mod marker;
pub mod narrow;
pub mod peer;
pub mod preview;
pub mod read;
pub mod settings;
pub mod sql;

pub use engine::MySqlEngine;
