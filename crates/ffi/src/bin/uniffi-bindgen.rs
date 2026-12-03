//! Generates Kotlin and Swift sources for `inline-ffi`:
//! `cargo run -p inline-ffi --features bindgen --bin uniffi-bindgen -- generate --library <lib> --language kotlin --out-dir <dir>`

fn main() {
    uniffi::uniffi_bindgen_main()
}
