//! Muse VM link wire format inside the Noise transport.
//!
//! Every Noise message carries one `NoiseTransportFrame` (a chunk of a larger
//! payload). Reassembled, client → VM payloads are a `ServiceRequest
//! {service, payload: ServiceFrame}` and VM → client payloads a
//! `ServiceResponse {payload: ServiceFrame}`. A `ServiceFrame` multiplexes
//! HTTP-like streams by `stream_id`. Field numbers follow the Muse Gadget
//! SDK's reference implementation (Apache-2.0).

use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Largest payload in one transport chunk.
pub const MAX_CHUNK_PAYLOAD: usize = 65_489;
const MAX_TOTAL_CHUNKS: u32 = 256;
/// Largest payload [`chunk`] accepts.
pub const MAX_PAYLOAD: usize = MAX_CHUNK_PAYLOAD * MAX_TOTAL_CHUNKS as usize;
const MAX_PENDING_ASSEMBLIES: usize = 16;
const MAX_ASSEMBLY_BYTES: usize = 16 * 1024 * 1024;
const ASSEMBLY_TTL: Duration = Duration::from_secs(60);

/// Malformed or out-of-bounds wire data.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("malformed Muse frame: {0}")]
pub struct WireError(pub &'static str);

type WireResult<T> = Result<T, WireError>;

/// VM backend a request is addressed to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Service {
    /// The VM daemon: chat, sessions, reactions, files.
    Daemon,
    /// The Gadget API under `/api/gadget/`.
    Gadget,
}

impl Service {
    fn number(self) -> u64 {
        match self {
            Service::Daemon => 0,
            Service::Gadget => 6,
        }
    }
}

/// HTTP-like header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Header {
    /// Name.
    pub key: String,
    /// Value.
    pub value: String,
}

impl Header {
    /// Builds a header.
    pub fn new(key: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            value: value.into(),
        }
    }
}

/// Reset codes.
pub const RESET_CANCELLED: i32 = 1;

/// A frame from the VM.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Inbound {
    /// Response head, possibly with the first (or only) body bytes.
    Response {
        /// HTTP status.
        status: i32,
        /// Body bytes.
        body: Vec<u8>,
        /// No more body follows.
        end: bool,
    },
    /// More body bytes.
    Body {
        /// Bytes.
        data: Vec<u8>,
        /// Last chunk.
        end: bool,
    },
    /// The stream was reset.
    Reset {
        /// Reset code.
        code: i32,
        /// Reason text.
        reason: String,
    },
}

// -- protobuf primitives ------------------------------------------------------

fn put_varint(out: &mut Vec<u8>, mut value: u64) {
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

fn put_key(out: &mut Vec<u8>, field: u32, wire: u8) {
    put_varint(out, (u64::from(field) << 3) | u64::from(wire));
}

fn put_varint_field(out: &mut Vec<u8>, field: u32, value: u64) {
    put_key(out, field, 0);
    put_varint(out, value);
}

fn put_bytes_field(out: &mut Vec<u8>, field: u32, data: &[u8]) {
    put_key(out, field, 2);
    put_varint(out, data.len() as u64);
    out.extend_from_slice(data);
}

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

enum Value<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Skipped,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn done(&self) -> bool {
        self.pos >= self.data.len()
    }

    fn varint(&mut self) -> WireResult<u64> {
        let mut value = 0u64;
        for i in 0..10 {
            let byte = *self
                .data
                .get(self.pos)
                .ok_or(WireError("truncated varint"))?;
            self.pos += 1;
            if i == 9 && byte & 0xfe != 0 {
                return Err(WireError("malformed varint"));
            }
            value |= u64::from(byte & 0x7f) << (7 * i);
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err(WireError("malformed varint"))
    }

    fn field(&mut self) -> WireResult<(u32, Value<'a>)> {
        let key = self.varint()?;
        let field = u32::try_from(key >> 3).map_err(|_| WireError("field number"))?;
        if field == 0 {
            return Err(WireError("field number"));
        }
        let value = match key & 7 {
            0 => Value::Varint(self.varint()?),
            1 => {
                self.skip(8)?;
                Value::Skipped
            }
            2 => {
                let len = usize::try_from(self.varint()?).map_err(|_| WireError("length"))?;
                let start = self.pos;
                self.skip(len)?;
                Value::Bytes(&self.data[start..start + len])
            }
            5 => {
                self.skip(4)?;
                Value::Skipped
            }
            _ => return Err(WireError("wire type")),
        };
        Ok((field, value))
    }

    fn skip(&mut self, len: usize) -> WireResult<()> {
        let end = self.pos.checked_add(len).ok_or(WireError("length"))?;
        if end > self.data.len() {
            return Err(WireError("truncated field"));
        }
        self.pos = end;
        Ok(())
    }
}

fn as_i32(value: u64) -> i32 {
    value as i64 as i32
}

// -- client → VM ----------------------------------------------------------------

fn encode_request(
    verb: &str,
    path: &str,
    headers: &[Header],
    body: &[u8],
    end_body: bool,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len() + 128);
    if !verb.is_empty() {
        put_bytes_field(&mut out, 1, verb.as_bytes());
    }
    if !path.is_empty() {
        put_bytes_field(&mut out, 2, path.as_bytes());
    }
    for header in headers {
        let mut h = Vec::new();
        if !header.key.is_empty() {
            put_bytes_field(&mut h, 1, header.key.as_bytes());
        }
        if !header.value.is_empty() {
            put_bytes_field(&mut h, 2, header.value.as_bytes());
        }
        put_bytes_field(&mut out, 3, &h);
    }
    if !body.is_empty() {
        put_bytes_field(&mut out, 4, body);
    }
    if end_body {
        put_varint_field(&mut out, 5, 1);
    }
    out
}

fn wrap(service: Service, stream_id: i64, kind_field: u32, inner: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(inner.len() + 16);
    if stream_id != 0 {
        put_varint_field(&mut frame, 1, stream_id as u64);
    }
    put_bytes_field(&mut frame, kind_field, inner);
    let mut out = Vec::with_capacity(frame.len() + 8);
    if service.number() != 0 {
        put_varint_field(&mut out, 1, service.number());
    }
    if !frame.is_empty() {
        put_bytes_field(&mut out, 2, &frame);
    }
    out
}

/// A complete request (head and body) on a new stream.
pub fn request_envelope(
    service: Service,
    stream_id: i64,
    verb: &str,
    path: &str,
    headers: &[Header],
    body: &[u8],
    end_body: bool,
) -> Vec<u8> {
    wrap(
        service,
        stream_id,
        2,
        &encode_request(verb, path, headers, body, end_body),
    )
}

/// More request body on an open stream.
pub fn body_envelope(service: Service, stream_id: i64, data: &[u8], end_body: bool) -> Vec<u8> {
    let mut inner = Vec::with_capacity(data.len() + 8);
    if !data.is_empty() {
        put_bytes_field(&mut inner, 1, data);
    }
    if end_body {
        put_varint_field(&mut inner, 2, 1);
    }
    wrap(service, stream_id, 4, &inner)
}

/// Cancels a stream.
pub fn reset_envelope(service: Service, stream_id: i64, code: i32, reason: &str) -> Vec<u8> {
    let mut inner = Vec::new();
    if code != 0 {
        put_varint_field(&mut inner, 1, code as i64 as u64);
    }
    if !reason.is_empty() {
        put_bytes_field(&mut inner, 2, reason.as_bytes());
    }
    wrap(service, stream_id, 5, &inner)
}

// -- VM → client ----------------------------------------------------------------

/// Decodes a reassembled `ServiceResponse`. `Ok(None)` for request frames
/// (the VM never sends them to a client) and empty frames.
pub fn decode_response_envelope(data: &[u8]) -> WireResult<Option<(i64, Inbound)>> {
    let mut payload: &[u8] = &[];
    let mut reader = Reader::new(data);
    while !reader.done() {
        if let (1, Value::Bytes(bytes)) = reader.field()? {
            payload = bytes;
        }
    }
    if payload.is_empty() {
        return Err(WireError("empty ServiceResponse"));
    }
    let mut stream_id = 0i64;
    let mut inbound = None;
    let mut reader = Reader::new(payload);
    while !reader.done() {
        match reader.field()? {
            (1, Value::Varint(v)) => stream_id = v as i64,
            (3, Value::Bytes(b)) => inbound = Some(decode_response(b)?),
            (4, Value::Bytes(b)) => inbound = Some(decode_body(b)?),
            (5, Value::Bytes(b)) => inbound = Some(decode_reset(b)?),
            (2, Value::Bytes(_)) => return Ok(None),
            _ => {}
        }
    }
    Ok(inbound.map(|frame| (stream_id, frame)))
}

fn decode_response(data: &[u8]) -> WireResult<Inbound> {
    let (mut status, mut body, mut end) = (0, Vec::new(), false);
    let mut reader = Reader::new(data);
    while !reader.done() {
        match reader.field()? {
            (1, Value::Varint(v)) => status = as_i32(v),
            (3, Value::Bytes(b)) => body = b.to_vec(),
            (4, Value::Varint(v)) => end = v != 0,
            _ => {}
        }
    }
    Ok(Inbound::Response { status, body, end })
}

fn decode_body(data: &[u8]) -> WireResult<Inbound> {
    let (mut bytes, mut end) = (Vec::new(), false);
    let mut reader = Reader::new(data);
    while !reader.done() {
        match reader.field()? {
            (1, Value::Bytes(b)) => bytes = b.to_vec(),
            (2, Value::Varint(v)) => end = v != 0,
            _ => {}
        }
    }
    Ok(Inbound::Body { data: bytes, end })
}

fn decode_reset(data: &[u8]) -> WireResult<Inbound> {
    let (mut code, mut reason) = (0, String::new());
    let mut reader = Reader::new(data);
    while !reader.done() {
        match reader.field()? {
            (1, Value::Varint(v)) => code = as_i32(v),
            (2, Value::Bytes(b)) => reason = String::from_utf8_lossy(b).into_owned(),
            _ => {}
        }
    }
    Ok(Inbound::Reset { code, reason })
}

// -- chunking -------------------------------------------------------------------

/// Splits a payload into `NoiseTransportFrame`s (one per Noise message).
pub fn chunk(payload: &[u8], chunk_id: i64) -> WireResult<Vec<Vec<u8>>> {
    let total = payload.len().div_ceil(MAX_CHUNK_PAYLOAD).max(1);
    if total > MAX_TOTAL_CHUNKS as usize {
        return Err(WireError("payload too large"));
    }
    let mut frames = Vec::with_capacity(total);
    for index in 0..total {
        let start = index * MAX_CHUNK_PAYLOAD;
        let part =
            &payload[start.min(payload.len())..(start + MAX_CHUNK_PAYLOAD).min(payload.len())];
        let mut out = Vec::with_capacity(part.len() + 24);
        if chunk_id != 0 {
            put_varint_field(&mut out, 1, chunk_id as u64);
        }
        if index != 0 {
            put_varint_field(&mut out, 2, index as u64);
        }
        put_varint_field(&mut out, 3, total as u64);
        if !part.is_empty() {
            put_bytes_field(&mut out, 4, part);
        }
        frames.push(out);
    }
    Ok(frames)
}

struct Assembly {
    parts: HashMap<u32, Vec<u8>>,
    total: u32,
    bytes: usize,
    created: Instant,
}

/// Reassembles chunked payloads. Any malformed chunk poisons it, as in the
/// reference implementation: the link must then be dropped.
#[derive(Default)]
pub struct Reassembler {
    pending: HashMap<i64, Assembly>,
    poisoned: bool,
}

impl Reassembler {
    /// Feeds one decrypted Noise message; returns a complete payload.
    pub fn feed(&mut self, frame: &[u8]) -> WireResult<Option<Vec<u8>>> {
        if self.poisoned {
            return Err(WireError("reassembler poisoned"));
        }
        let result = self.feed_inner(frame);
        if result.is_err() {
            self.poisoned = true;
        }
        result
    }

    fn feed_inner(&mut self, frame: &[u8]) -> WireResult<Option<Vec<u8>>> {
        let (mut id, mut index, mut total, mut payload) = (0i64, 0u32, 1u32, &[][..]);
        let mut reader = Reader::new(frame);
        while !reader.done() {
            match reader.field()? {
                (1, Value::Varint(v)) => id = v as i64,
                (2, Value::Varint(v)) => {
                    index = u32::try_from(v).map_err(|_| WireError("index"))?
                }
                (3, Value::Varint(v)) => {
                    total = u32::try_from(v).map_err(|_| WireError("total"))?
                }
                (4, Value::Bytes(b)) => payload = b,
                _ => {}
            }
        }
        if total == 0 || total > MAX_TOTAL_CHUNKS || index >= total {
            return Err(WireError("chunk bounds"));
        }
        if payload.len() > MAX_CHUNK_PAYLOAD {
            return Err(WireError("chunk too large"));
        }
        if total == 1 {
            return Ok(Some(payload.to_vec()));
        }
        self.pending
            .retain(|_, a| a.created.elapsed() <= ASSEMBLY_TTL);
        if !self.pending.contains_key(&id) && self.pending.len() >= MAX_PENDING_ASSEMBLIES {
            return Err(WireError("too many assemblies"));
        }
        let assembly = self.pending.entry(id).or_insert_with(|| Assembly {
            parts: HashMap::new(),
            total,
            bytes: 0,
            created: Instant::now(),
        });
        if assembly.total != total || assembly.parts.contains_key(&index) {
            return Err(WireError("inconsistent chunks"));
        }
        assembly.bytes += payload.len();
        if assembly.bytes > MAX_ASSEMBLY_BYTES {
            return Err(WireError("assembly too large"));
        }
        assembly.parts.insert(index, payload.to_vec());
        if assembly.parts.len() < total as usize {
            return Ok(None);
        }
        let mut assembly = self.pending.remove(&id).expect("present");
        let mut out = Vec::with_capacity(assembly.bytes);
        for i in 0..total {
            out.extend(
                assembly
                    .parts
                    .remove(&i)
                    .ok_or(WireError("missing chunk"))?,
            );
        }
        Ok(Some(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(data: &[u8]) -> String {
        data.iter().map(|b| format!("{b:02x}")).collect()
    }

    // Byte fixtures produced by the Gadget SDK's Python encoder
    // (`encode_service_request(ServiceRequest(payload=encode_service_frame(...)))`).
    #[test]
    fn request_matches_reference_encoding() {
        let got = request_envelope(
            Service::Daemon,
            1,
            "GET",
            "/identity",
            &[Header::new("x-app-id", "hatch-web")],
            b"",
            true,
        );
        assert_eq!(
            hex(&got),
            "122d080112290a0347455412092f6964656e746974791a150a08782d6170702d6964120968617463682d7765622801"
        );
    }

    #[test]
    fn gadget_service_and_body() {
        let got = body_envelope(Service::Gadget, 7, b"{}", true);
        assert_eq!(hex(&got), "0806120a080722060a027b7d1001");
    }

    #[test]
    fn response_round_trip() {
        // ServiceResponse{payload: ServiceFrame{stream_id: 3, response{status 200, body "ok", end}}}
        let mut resp = Vec::new();
        put_varint_field(&mut resp, 1, 200);
        put_bytes_field(&mut resp, 3, b"ok");
        put_varint_field(&mut resp, 4, 1);
        let mut frame = Vec::new();
        put_varint_field(&mut frame, 1, 3);
        put_bytes_field(&mut frame, 3, &resp);
        let mut env = Vec::new();
        put_bytes_field(&mut env, 1, &frame);
        assert_eq!(
            decode_response_envelope(&env).unwrap(),
            Some((
                3,
                Inbound::Response {
                    status: 200,
                    body: b"ok".to_vec(),
                    end: true
                }
            ))
        );
    }

    #[test]
    fn chunking_round_trips_large_payloads() {
        let payload: Vec<u8> = (0..(MAX_CHUNK_PAYLOAD * 2 + 10)).map(|i| i as u8).collect();
        let frames = chunk(&payload, -42).unwrap();
        assert_eq!(frames.len(), 3);
        let mut r = Reassembler::default();
        assert_eq!(r.feed(&frames[2]).unwrap(), None);
        assert_eq!(r.feed(&frames[0]).unwrap(), None);
        assert_eq!(r.feed(&frames[1]).unwrap(), Some(payload));
    }

    #[test]
    fn single_empty_chunk() {
        let frames = chunk(b"", 5).unwrap();
        let mut r = Reassembler::default();
        assert_eq!(r.feed(&frames[0]).unwrap(), Some(Vec::new()));
    }

    #[test]
    fn bad_chunk_poisons() {
        let mut r = Reassembler::default();
        let mut bad = Vec::new();
        put_varint_field(&mut bad, 2, 5);
        put_varint_field(&mut bad, 3, 2);
        assert!(r.feed(&bad).is_err());
        assert!(r.feed(&chunk(b"x", 1).unwrap()[0]).is_err());
    }
}
