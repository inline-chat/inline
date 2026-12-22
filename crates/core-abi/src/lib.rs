#![doc = include_str!("../README.md")]
#![warn(missing_docs)]

use inline_core::json::JsonCore;
use serde_json::{Value, json};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

/// The version of these functions and of the JSON that goes through them.
pub const ABI_VERSION: u32 = 1;

/// One account's core, and what it last said.
pub struct InlineCore {
    core: Result<JsonCore, String>,
    output: Vec<u8>,
}

impl InlineCore {
    /// See [`JsonCore::open`].
    pub fn open(start: &[u8]) -> Self {
        let core = guarded(|| JsonCore::open(&parse(start)?)).unwrap_or_else(Err);
        let output = match &core {
            Ok(_) => json!({}),
            Err(error) => json!({"error": error, "broken": true}),
        };
        Self {
            core,
            output: output.to_string().into_bytes(),
        }
    }

    /// See [`JsonCore::step`]. The answer is in [`InlineCore::output`].
    pub fn step(&mut self, line: &[u8]) {
        let answer = match &mut self.core {
            Ok(core) => match guarded(|| core.step(&parse(line)?)) {
                Ok(Ok(answer)) => answer,
                Ok(Err(error)) => json!({ "error": error }),
                Err(broken) => {
                    // Half a step may have happened: only a new core is right.
                    let answer = json!({"error": broken, "broken": true});
                    self.core = Err(broken);
                    answer
                }
            },
            Err(error) => json!({"error": error, "broken": true}),
        };
        self.output.clear();
        serde_json::to_writer(&mut self.output, &answer).expect("a value is always JSON");
    }

    /// What the last call said.
    pub fn output(&self) -> &[u8] {
        &self.output
    }
}

fn parse(bytes: &[u8]) -> Result<Value, String> {
    serde_json::from_slice(bytes).map_err(|error| format!("not JSON: {error}"))
}

/// Turns a panic into an error: it must not cross into another language.
fn guarded<T>(body: impl FnOnce() -> T) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(body)).map_err(|panic| {
        let text = panic
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| panic.downcast_ref::<&str>().copied())
            .unwrap_or("a panic");
        format!("the core broke: {text}")
    })
}

// ---- the functions --------------------------------------------------------

/// See [`ABI_VERSION`].
#[unsafe(no_mangle)]
pub extern "C" fn inline_core_abi_version() -> u32 {
    ABI_VERSION
}

/// Memory for `len` bytes, for a host that cannot lend its own (WebAssembly).
/// Give it back with [`inline_core_dealloc`].
#[unsafe(no_mangle)]
pub extern "C" fn inline_core_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0_u8; len].into_boxed_slice()).cast()
}

/// Gives memory back.
///
/// # Safety
///
/// `bytes` came from [`inline_core_alloc`] with this `len`, and nobody uses it
/// any more.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn inline_core_dealloc(bytes: *mut u8, len: usize) {
    // SAFETY: the caller promises it is a box this crate made, with this length.
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(bytes, len)) });
}

/// Opens a core from JSON. Never null: whether it worked is in its output.
///
/// # Safety
///
/// `start` points to `len` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn inline_core_open(start: *const u8, len: usize) -> *mut InlineCore {
    // SAFETY: the caller promises `len` readable bytes.
    Box::into_raw(Box::new(InlineCore::open(unsafe { lent(start, len) })))
}

/// Does one step. The answer is the core's output until the next call.
///
/// # Safety
///
/// `core` is open, no other thread uses it, and `step` points to `len` readable
/// bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn inline_core_step(core: *mut InlineCore, step: *const u8, len: usize) {
    // SAFETY: the caller promises an open core of its own, and `len` readable
    // bytes.
    unsafe { (*core).step(lent(step, len)) }
}

/// Where the core's last output starts. It stays there until the next call.
///
/// # Safety
///
/// `core` is open.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn inline_core_output(core: *const InlineCore) -> *const u8 {
    // SAFETY: the caller promises an open core.
    unsafe { (*core).output.as_ptr() }
}

/// How many bytes the core's last output has.
///
/// # Safety
///
/// `core` is open.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn inline_core_output_len(core: *const InlineCore) -> usize {
    // SAFETY: the caller promises an open core.
    unsafe { (*core).output.len() }
}

/// Ends a core. Null is fine.
///
/// # Safety
///
/// `core` is open or null, and nobody uses it any more.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn inline_core_close(core: *mut InlineCore) {
    if !core.is_null() {
        // SAFETY: the caller promises it came from `inline_core_open`, once.
        drop(unsafe { Box::from_raw(core) });
    }
}

/// # Safety
///
/// `bytes` points to `len` readable bytes that outlive the result.
unsafe fn lent<'a>(bytes: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        return &[];
    }
    // SAFETY: the caller's promise.
    unsafe { slice::from_raw_parts(bytes, len) }
}
