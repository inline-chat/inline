//! Service constructors and little-endian readers for the record layer.

use inline_protocol::secure::{MAX_GZIP_OUTPUT_BYTES, gzip_packed_data};
use std::io::Read as _;

pub(crate) const BOOL_TRUE: u32 = 0x9972_75b5;
pub(crate) const RPC_RESULT: u32 = 0xf35c_6d01;
pub(crate) const NEW_SESSION_CREATED: u32 = 0x9ec2_0908;
pub(crate) const MSGS_ACK: u32 = 0x62d6_b459;
pub(crate) const BAD_MSG_NOTIFICATION: u32 = 0xa7ef_f811;
pub(crate) const BAD_SERVER_SALT: u32 = 0xedab_447b;
pub(crate) const VECTOR: u32 = 0x1cb5_c415;
pub(crate) const PING: u32 = 0x7abe_77ec;
pub(crate) const PONG: u32 = 0x3477_73c5;
pub(crate) const MSGS_STATE_INFO: u32 = 0x04de_b57d;

/// A structurally invalid service message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Malformed;

pub(crate) fn read_u32(bytes: &[u8], offset: usize) -> Result<u32, Malformed> {
    Ok(u32::from_le_bytes(
        bytes
            .get(offset..offset + 4)
            .ok_or(Malformed)?
            .try_into()
            .map_err(|_| Malformed)?,
    ))
}

pub(crate) fn read_i32(bytes: &[u8], offset: usize) -> Result<i32, Malformed> {
    read_u32(bytes, offset).map(|value| value as i32)
}

pub(crate) fn read_i64(bytes: &[u8], offset: usize) -> Result<i64, Malformed> {
    Ok(i64::from_le_bytes(
        bytes
            .get(offset..offset + 8)
            .ok_or(Malformed)?
            .try_into()
            .map_err(|_| Malformed)?,
    ))
}

/// Reads a `Vector<long>` at `offset`.
pub(crate) fn decode_long_vector(bytes: &[u8], offset: usize) -> Result<Vec<i64>, Malformed> {
    let count = usize::try_from(read_u32(bytes, offset + 4)?).map_err(|_| Malformed)?;
    if read_u32(bytes, offset)? != VECTOR || bytes.len() != offset + 8 + count.saturating_mul(8) {
        return Err(Malformed);
    }
    (0..count)
        .map(|index| read_i64(bytes, offset + 8 + index * 8))
        .collect()
}

pub(crate) fn encode_ping(ping_id: i64) -> Vec<u8> {
    [PING.to_le_bytes().as_slice(), &ping_id.to_le_bytes()].concat()
}

/// Wraps a handshake body in the unencrypted MTProto envelope.
pub(crate) fn encode_unencrypted(message_id: i64, body: &[u8]) -> Result<Vec<u8>, Malformed> {
    if body.is_empty() || !body.len().is_multiple_of(4) {
        return Err(Malformed);
    }
    Ok([
        0_i64.to_le_bytes().as_slice(),
        &message_id.to_le_bytes(),
        &(body.len() as i32).to_le_bytes(),
        body,
    ]
    .concat())
}

/// Unwraps an unencrypted MTProto envelope.
pub(crate) fn decode_unencrypted(packet: &[u8]) -> Result<Vec<u8>, Malformed> {
    if packet.len() < 24 || read_i64(packet, 0)? != 0 {
        return Err(Malformed);
    }
    let length = read_i32(packet, 16)?;
    if length <= 0 || length % 4 != 0 || packet.len() != 20 + length as usize {
        return Err(Malformed);
    }
    Ok(packet[20..].to_vec())
}

/// Returns `body` unchanged unless it is `gzip_packed`, which is inflated
/// with a bounded decoder that also checks the trailer CRC and size.
pub fn unpack_gzip(body: Vec<u8>) -> Result<Vec<u8>, InvalidGzip> {
    let Some(stream) = gzip_packed_data(&body).map_err(|_| InvalidGzip)? else {
        return Ok(body);
    };
    let mut inflated = Vec::new();
    flate2::read::GzDecoder::new(stream)
        .take(MAX_GZIP_OUTPUT_BYTES as u64 + 1)
        .read_to_end(&mut inflated)
        .map_err(|_| InvalidGzip)?;
    if inflated.len() > MAX_GZIP_OUTPUT_BYTES {
        return Err(InvalidGzip);
    }
    Ok(inflated)
}

/// A `gzip_packed` object that failed to inflate within bounds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidGzip;
