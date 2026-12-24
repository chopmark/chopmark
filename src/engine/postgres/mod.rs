// The Postgres engine: Chopmark's own Postgres client and everything that reads or
// writes a Postgres database (plan section 4). Moved here whole from src/ (step R2).

// Behind the feature "postgres" (plan step R9), except `sql`: the quoting and showing of
// names is pure and the words of every engine use it, so it is always compiled.
#[cfg(feature = "postgres")]
pub mod apply;
#[cfg(feature = "postgres")]
pub mod catalog;
#[cfg(feature = "postgres")]
pub mod defaults;
#[cfg(feature = "postgres")]
pub mod describe;
#[cfg(feature = "postgres")]
pub mod init;
#[cfg(feature = "postgres")]
pub mod marker;
#[cfg(feature = "postgres")]
pub mod pg;
#[cfg(feature = "postgres")]
pub mod preview;
#[cfg(feature = "postgres")]
pub mod privileges;
#[cfg(feature = "postgres")]
pub mod read;
pub mod row_security;
#[cfg(feature = "postgres")]
pub mod rows;
pub mod sql;

#[cfg(feature = "postgres")]
mod engine;
#[cfg(feature = "postgres")]
pub use engine::PostgresEngine;

#[cfg(all(test, feature = "postgres"))]
mod seal_tests;
#[cfg(all(test, feature = "postgres"))]
mod witness_tests;
