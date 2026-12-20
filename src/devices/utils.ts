import * as ip from 'ip-address';

import {PROLINK_HEADER} from 'src/constants';
import {Device} from 'src/types';

/**
 * Converts a stage-3 Pro DJ Link announce (0x06) to a device object.
 *
 * Returns null for foreign traffic and incomplete announces.
 */
export function deviceFromPacket(packet: Buffer) {
  if (packet.indexOf(PROLINK_HEADER) !== 0) {
    return null;
  }

  if (packet[0x0a] !== 0x06) {
    return null;
  }

  // The device type at 0x34 is the last byte needed to populate the device.
  if (packet.length < 0x35) {
    return null;
  }

  const name = packet
    .slice(0x0c, 0x0c + 20)
    .toString()
    .replace(/\0/g, '');

  const device: Device = {
    name,
    id: packet[0x24],
    type: packet[0x34],
    macAddr: new Uint8Array(packet.slice(0x26, 0x26 + 6)),
    ip: ip.Address4.fromInteger(packet.readUInt32BE(0x2c)),
  };

  return device;
}
