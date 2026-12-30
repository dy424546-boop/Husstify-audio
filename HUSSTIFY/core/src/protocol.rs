//! Audio packet framing.
//!
//! ```text
//! 0      magic    0xA5
//! 1      version  0x01
//! 2..4   seq      u16, big endian, wraps
//! 4..8   host_ms  u32, big endian, low bits of the host session clock
//! 8..    payload  Opus frame
//! ```
//!
//! The host timestamp is the whole point of the header: it is what lets every
//! listener schedule the same frame on the same shared timeline.

/// First byte of every packet.
pub const MAGIC: u8 = 0xA5;
/// Protocol version. Bump on any header change.
pub const VERSION: u8 = 0x01;
/// Bytes before the payload.
pub const HEADER_LEN: usize = 8;
/// Upper bound for one frame (well under a typical MTU with RTP/SRTP overhead).
pub const MAX_PAYLOAD: usize = 1500;

/// Why a buffer could not be parsed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PacketError {
    /// Fewer than [`HEADER_LEN`] bytes.
    TooShort,
    /// Wrong magic byte.
    BadMagic,
    /// Unknown protocol version.
    BadVersion,
    /// Payload larger than [`MAX_PAYLOAD`].
    PayloadTooLarge,
}

/// A parsed audio packet borrowing its payload from the input buffer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AudioPacket<'a> {
    /// Sequence number, wraps at `u16::MAX`.
    pub seq: u16,
    /// Host session clock, milliseconds.
    pub host_ms: u32,
    /// Encoded audio.
    pub payload: &'a [u8],
}

/// Frame an encoded Opus payload for the wire.
pub fn encode_packet(seq: u16, host_ms: u32, payload: &[u8]) -> Result<Vec<u8>, PacketError> {
    if payload.len() > MAX_PAYLOAD {
        return Err(PacketError::PayloadTooLarge);
    }
    let mut buf = Vec::with_capacity(HEADER_LEN + payload.len());
    buf.push(MAGIC);
    buf.push(VERSION);
    buf.extend_from_slice(&seq.to_be_bytes());
    buf.extend_from_slice(&host_ms.to_be_bytes());
    buf.extend_from_slice(payload);
    Ok(buf)
}

/// Parse a received packet.
pub fn decode_packet(buf: &[u8]) -> Result<AudioPacket<'_>, PacketError> {
    if buf.len() < HEADER_LEN {
        return Err(PacketError::TooShort);
    }
    if buf[0] != MAGIC {
        return Err(PacketError::BadMagic);
    }
    if buf[1] != VERSION {
        return Err(PacketError::BadVersion);
    }
    let seq = u16::from_be_bytes([buf[2], buf[3]]);
    let host_ms = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    Ok(AudioPacket {
        seq,
        host_ms,
        payload: &buf[HEADER_LEN..],
    })
}

/// Distance between two sequence numbers, tolerant of wraparound.
pub fn seq_gap(prev: u16, next: u16) -> u16 {
    next.wrapping_sub(prev)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_a_packet() {
        let payload = [1u8, 2, 3, 4, 5, 6];
        let buf = encode_packet(u16::MAX, 123_456, &payload).unwrap();
        let decoded = decode_packet(&buf).unwrap();
        assert_eq!(decoded.seq, u16::MAX);
        assert_eq!(decoded.host_ms, 123_456);
        assert_eq!(decoded.payload, &payload[..]);
        assert_eq!(buf.len(), HEADER_LEN + payload.len());
    }

    #[test]
    fn rejects_short_buffers() {
        assert_eq!(decode_packet(&[0u8; 4]), Err(PacketError::TooShort));
        assert_eq!(decode_packet(&[]), Err(PacketError::TooShort));
    }

    #[test]
    fn rejects_wrong_magic_and_version() {
        let mut buf = encode_packet(1, 2, &[]).unwrap();
        buf[0] = 0x00;
        assert_eq!(decode_packet(&buf), Err(PacketError::BadMagic));

        let mut buf = encode_packet(1, 2, &[]).unwrap();
        buf[1] = 0x02;
        assert_eq!(decode_packet(&buf), Err(PacketError::BadVersion));
    }

    #[test]
    fn refuses_oversized_payloads() {
        let payload = vec![0u8; MAX_PAYLOAD + 1];
        assert_eq!(
            encode_packet(0, 0, &payload),
            Err(PacketError::PayloadTooLarge)
        );
        // Exactly at the limit is allowed.
        let ok_payload = vec![0u8; MAX_PAYLOAD];
        assert!(encode_packet(0, 0, &ok_payload).is_ok());
    }

    #[test]
    fn sequence_gaps_wrap() {
        assert_eq!(seq_gap(65534, 1), 3);
        assert_eq!(seq_gap(10, 12), 2);
        assert_eq!(seq_gap(10, 10), 0);
    }
}
