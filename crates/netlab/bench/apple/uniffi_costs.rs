//! UniFFI call costs for a Rust core hosted by Swift.
use std::sync::{Arc, Mutex};
uniffi::setup_scaffolding!();

#[uniffi::export(with_foreign)]
pub trait Sink: Send + Sync {
    fn on_event(&self, kind: u32, payload: Vec<u8>);
}

#[derive(uniffi::Object)]
pub struct Core {
    state: Mutex<u64>,
    sink: Arc<dyn Sink>,
}

#[uniffi::export]
impl Core {
    #[uniffi::constructor]
    pub fn new(sink: Arc<dyn Sink>) -> Arc<Self> {
        Arc::new(Self { state: Mutex::new(0), sink })
    }
    /// A command with a scalar: the enqueue-only call shape.
    pub fn tick(&self, value: u64) -> u64 {
        let mut state = self.state.lock().unwrap();
        *state = state.wrapping_add(value);
        *state
    }
    /// A command carrying bytes (an encoded message).
    pub fn send(&self, payload: Vec<u8>) -> u64 {
        payload.len() as u64
    }
    /// A synchronous reader returning a record list (first-frame reads).
    pub fn read(&self, count: u32) -> Vec<Row> {
        (0..count).map(|i| Row { id: i64::from(i), title: format!("chat {i}"), unread: i }).collect()
    }
    /// Emits `count` events of `size` bytes through the foreign callback.
    pub fn emit(&self, count: u32, size: u32) {
        let payload = vec![7u8; size as usize];
        for i in 0..count {
            self.sink.on_event(i, payload.clone());
        }
    }
}

#[derive(uniffi::Record)]
pub struct Row {
    pub id: i64,
    pub title: String,
    pub unread: u32,
}
