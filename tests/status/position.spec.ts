import {PROLINK_HEADER} from 'src/constants';
import {positionFromPacket} from 'src/status/utils';

describe('positionFromPacket', () => {
  test('returns undefined for non-prolink packet', () => {
    const packet = Buffer.from([]);
    expect(positionFromPacket(packet)).toBeUndefined();
  });

  function positionPacket() {
    const packet = Buffer.alloc(0x40);
    packet.set(PROLINK_HEADER);
    packet[0x0a] = 0x0b;
    packet[0x20] = 0x00;
    packet[0x21] = 3;
    packet.writeUInt16BE(0x0038, 0x22);
    return packet;
  }

  test('ignores a beat packet with the same subtype and enough position data', () => {
    const packet = positionPacket();
    packet[0x0a] = 0x28;
    packet.writeUInt32BE(469, 0x24);
    packet.writeUInt32BE(938, 0x28);
    expect(positionFromPacket(packet)).toBeUndefined();
  });

  test('returns undefined for packet with wrong subtype', () => {
    const packet = positionPacket();
    packet[0x20] = 0x02;
    expect(positionFromPacket(packet)).toBeUndefined();
  });

  test('returns undefined for packet that is too short', () => {
    expect(positionFromPacket(positionPacket().subarray(0, 0x33))).toBeUndefined();
  });

  test('rejects a short declared payload', () => {
    const packet = positionPacket();
    packet.writeUInt16BE(5, 0x22);
    expect(positionFromPacket(packet)).toBeUndefined();
  });

  test('parses a valid position packet from CDJ-3000', () => {
    const packet = positionPacket();
    packet.writeUInt32BE(180, 0x24); // Track length = 180 seconds (3:00)
    packet.writeUInt32BE(45500, 0x28); // Playhead = 45.5 seconds
    packet.writeInt32BE(326 * 64, 0x2c); // Pitch = 3.26% (326 * 64)
    packet.writeUInt32BE(1202, 0x30); // BPM = 120.2 (1202 / 10)

    const position = positionFromPacket(packet);

    expect(position).toEqual({
      deviceId: 3,
      trackLength: 180,
      playhead: 45500,
      pitch: 3.26,
      bpm: 120.2,
    });
  });

  test('handles unknown BPM (0xffffffff)', () => {
    const packet = positionPacket();
    packet[0x21] = 0x02;
    packet.writeUInt32BE(200, 0x24);
    packet.writeUInt32BE(10000, 0x28);
    packet.writeInt32BE(0, 0x2c);
    packet.writeUInt32BE(0xffffffff, 0x30); // Unknown BPM

    const position = positionFromPacket(packet);

    expect(position?.bpm).toBeNull();
  });

  test('handles negative pitch values', () => {
    const packet = positionPacket();
    packet[0x21] = 0x01;
    packet.writeUInt32BE(240, 0x24);
    packet.writeUInt32BE(60000, 0x28);
    packet.writeInt32BE(-200 * 64, 0x2c); // Pitch = -2.0% (-200 * 64)
    packet.writeUInt32BE(1180, 0x30); // BPM = 118.0

    const position = positionFromPacket(packet);

    expect(position?.pitch).toBe(-2.0);
  });

  test('returns undefined for any truncated packet', () => {
    const packet = Buffer.alloc(0x40);

    PROLINK_HEADER.forEach((byte, i) => (packet[i] = byte));

    packet[0x0a] = 0x0b;
    packet[0x20] = 0x00;
    packet[0x21] = 0x03;
    packet.writeUInt16BE(0x0038, 0x22);

    for (let length = 0; length < 0x34; length++) {
      const truncated = packet.subarray(0, length);

      expect(() => positionFromPacket(truncated)).not.toThrow();
      expect(positionFromPacket(truncated)).toBeUndefined();
    }
  });

  test('handles track at start (playhead = 0)', () => {
    const packet = positionPacket();
    packet[0x21] = 0x04;
    packet.writeUInt32BE(300, 0x24);
    packet.writeUInt32BE(0, 0x28); // Playhead at start
    packet.writeInt32BE(0, 0x2c);
    packet.writeUInt32BE(1280, 0x30);

    const position = positionFromPacket(packet);

    expect(position).toBeDefined();
    expect(position?.playhead).toBe(0);
  });
});
