import {readMock} from 'tests/utils';

import {PROLINK_HEADER} from 'src/constants';
import {deviceFromPacket} from 'src/devices/utils';
import {DeviceType} from 'src/types';

describe('deviceFromPacket', () => {
  it('ignores packets without the prolink header', () => {
    expect(deviceFromPacket(Buffer.from([]))).toBeNull();
    expect(deviceFromPacket(Buffer.from('not a prolink packet'))).toBeNull();
    expect(deviceFromPacket(Buffer.from([0x00, ...PROLINK_HEADER, 0x06]))).toBeNull();
  });

  it('only handles announce (0x06) packets', async () => {
    const packet = await readMock('announce-cdj-2.dat');
    packet[0x0a] = 0x05;

    expect(deviceFromPacket(packet)).toBeNull();
  });

  it('ignores truncated announce packets', async () => {
    const packet = await readMock('announce-cdj-2.dat');

    for (let length = 0; length < 0x35; length++) {
      expect(deviceFromPacket(packet.subarray(0, length))).toBeNull();
    }
  });

  it('handles a real announce packet', async () => {
    const packet = await readMock('announce-cdj-2.dat');

    const expected = {
      id: 2,
      type: DeviceType.CDJ,
      name: 'CDJ-2000nexus',
      ip: expect.objectContaining({address: '10.0.0.207'}),
      macAddr: Uint8Array.of(116, 94, 28, 87, 130, 216),
    };

    expect(deviceFromPacket(packet)).toEqual(expected);
    expect(deviceFromPacket(packet.subarray(0, 0x35))).toEqual(expected);
  });
});
