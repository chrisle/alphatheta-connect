import {Socket} from 'dgram';

import {BEAT_PORT, PROLINK_HEADER, STATUS_PORT} from 'src/constants';
import type DeviceManager from 'src/devices';
import {isPlaying} from 'src/mixstatus/utils';
import type StatusEmitter from 'src/status';
import {CDJStatus, Device, DeviceType} from 'src/types';
import {buildName} from 'src/utils';
import {udpSend} from 'src/utils/udp';

import {LoadSource, makeLoadTrackPacket} from './load';
import {
  makeStagehandConnectPacket,
  makeStagehandPrefWritePacket,
  makeStagehandTransportPacket,
  StagehandKey,
} from './stagehand';

export {LoadSource, makeLoadTrackPacket} from './load';
export {StagehandKey} from './stagehand';

interface Options {
  hostDevice: Device;
  device: Device;
  playState: CDJStatus.PlayState.Cued | CDJStatus.PlayState.Playing;
}

// Allow several status intervals for a toggle to take effect before retrying.
const PLAY_CONFIRMATION_MS = 1000;

interface PendingToggle {
  playing: boolean;
  sent: Promise<void>;
  expiresAt: number;
}

interface PlayerConnection {
  device: Device;
  ready: Promise<number>;
}

const STATE_MAP = {
  [CDJStatus.PlayState.Cued]: 0x01,
  [CDJStatus.PlayState.Playing]: 0x00,
};

/**
 * Generates the packet used to control the playstate of CDJs in active connection mode
 */
export const makePlaystatePacket = ({hostDevice, device, playState}: Options) =>
  Uint8Array.from([
    ...PROLINK_HEADER,
    ...[0x02],
    ...buildName(hostDevice),
    ...[0x01, 0x00],
    ...[hostDevice.id],
    ...[0x00, 0x04],
    ...new Array(4)
      .fill(0x00)
      .map((_, i) => (i === device.id ? STATE_MAP[playState] : 0)),
  ]);

export default class Control {
  #hostDevice: Device;
  /**
   * The socket used to send control packets
   */
  #beatSocket: Socket;
  /**
   * The socket bound to the status port, which the Load Track command must
   * leave from: a CDJ-3000 ignores it from any other port. Absent when the
   * control service was built without one.
   */
  #statusSocket: Socket | null;
  /**
   * The status of every player, as last reported. A Stagehand has one
   * play/pause key and no other way to start or stop a player, so `play` and
   * `pause` read the state from here. Absent when the control service was
   * built without a status emitter.
   */
  #statusEmitter: StatusEmitter | null;
  #statuses = new Map<number, CDJStatus.State>();
  #pending = new Map<number, PendingToggle>();
  #deviceManager?: DeviceManager;
  #connected = new Map<number, PlayerConnection>();

  constructor(
    beatSocket: Socket,
    hostDevice: Device,
    statusSocket: Socket | null = null,
    statusEmitter: StatusEmitter | null = null,
    deviceManager?: DeviceManager
  ) {
    this.#beatSocket = beatSocket;
    this.#statusSocket = statusSocket;
    this.#statusEmitter = statusEmitter;
    this.#hostDevice = hostDevice;
    this.#deviceManager = deviceManager;
    deviceManager?.on('disconnected', this.#onDisconnected);
    statusEmitter?.on('status', this.#onStatus);
  }

  #onStatus = (status: CDJStatus.State) => {
    const id = status.deviceId;
    if (this.#deviceManager && !this.#deviceManager.devices.has(id)) {
      return;
    }
    this.#statuses.set(id, status);
    const pending = this.#pending.get(id);
    if (
      pending &&
      pending.expiresAt !== Infinity &&
      pending.playing === isPlaying(status)
    ) {
      this.#pending.delete(id);
    }
  };

  #onDisconnected = ({id}: Device) => {
    this.#statuses.delete(id);
    this.#pending.delete(id);
    this.#connected.delete(id);
  };

  /** The last status reported by this player since it joined the link. */
  getStatus(device: Device) {
    return this.#statuses.get(device.id);
  }

  /**
   * Take control of a player as a Stagehand, so that it obeys our key events.
   * Sent once, before the first key to a player, by everything below that
   * sends keys; call it again if a player has been restarted.
   */
  async connect(device: Device) {
    await this.#startConnection(device).ready;
  }

  #startConnection(device: Device): PlayerConnection {
    const p = makeStagehandConnectPacket(this.#hostDevice);
    const connection = {
      device,
      ready: udpSend(this.#beatSocket, p, BEAT_PORT, device.ip.address).catch(err => {
        if (this.#connected.get(device.id) === connection) {
          this.#connected.delete(device.id);
        }
        throw err;
      }),
    };
    this.#connected.set(device.id, connection);
    return connection;
  }

  #connection(device: Device) {
    const existing = this.#connected.get(device.id);
    return existing?.device.ip.address === device.ip.address
      ? existing
      : this.#startConnection(device);
  }

  /**
   * Let go of every player we took control of, and stop following their
   * status.
   */
  async disconnect() {
    this.#statusEmitter?.off('status', this.#onStatus);
    this.#deviceManager?.off('disconnected', this.#onDisconnected);
    this.#statuses.clear();
    this.#pending.clear();
    const players = [...this.#connected.values()];
    this.#connected.clear();
    const p = makeStagehandConnectPacket(this.#hostDevice, false);
    await Promise.all(
      players.map(({device}) =>
        udpSend(this.#beatSocket, p, BEAT_PORT, device.ip.address)
      )
    );
  }

  /**
   * Send one Stagehand key event (0x07) carrying `key` with the press /
   * release flag, for keys the named methods do not cover. See
   * {@link StagehandKey}.
   */
  async transport(device: Device, key: number, press: boolean) {
    const connection = this.#connection(device);
    await connection.ready;
    await this.#sendKey(connection, key, press);
  }

  async #sendKey(connection: PlayerConnection, key: number, press: boolean) {
    const {device} = connection;
    // A late connect callback or key release must not reach a replacement player.
    if (this.#connected.get(device.id) !== connection) {
      throw new Error(`player ${device.id} disconnected during transport`);
    }
    const p = makeStagehandTransportPacket(this.#hostDevice, key, press);
    await udpSend(this.#beatSocket, p, BEAT_PORT, device.ip.address);
  }

  /**
   * Tell a player to load a track, as rekordbox does when a row is dragged
   * onto a deck: the Load Track command (0x19) from our status port to the
   * player's. The player answers 0x1a and the load shows in its next status.
   *
   * `source` names where the track lives: a device number and its slot (a
   * player's USB or SD, or the rekordbox slot of a library served over the
   * link).
   */
  async loadTrack(device: Device, trackId: number, source: LoadSource) {
    if (this.#statusSocket === null) {
      throw new Error(
        'loadTrack needs the status socket; connect through ProlinkNetwork'
      );
    }
    const p = makeLoadTrackPacket(this.#hostDevice, device, trackId, source);
    await udpSend(this.#statusSocket, p, STATUS_PORT, device.ip.address);
  }

  /**
   * Start or stop a CDJ on the network.
   * Delegates automatically to Stagehand-specific transport control if connected in Stagehand mode.
   */
  async setPlayState(device: Device, playState: Options['playState']) {
    if (this.#hostDevice.type === DeviceType.Stagehand) {
      if (playState === CDJStatus.PlayState.Playing) {
        await this.play(device);
      } else {
        await this.pause(device);
      }
      return;
    }

    const packet = makePlaystatePacket({hostDevice: this.#hostDevice, device, playState});
    await udpSend(this.#beatSocket, packet, BEAT_PORT, device.ip.address);
  }

  /**
   * Press the Stagehand PLAY/PAUSE key once: it starts a stopped player and
   * stops a playing one.
   */
  async togglePlayPause(device: Device) {
    await this.#toggle(device);
  }

  async #toggle(device: Device, target?: boolean) {
    const connection = this.#connection(device);
    await connection.ready;
    // A physical key press may have reached the target while we connected.
    const status = this.getStatus(device);
    if (status && isPlaying(status) === target) {
      return;
    }
    await this.#sendKey(connection, StagehandKey.PlayPause, true);
    await this.#sendKey(connection, StagehandKey.PlayPause, false);
  }

  /**
   * Start a player, unless it is playing already: the Stagehand key only
   * toggles, so this goes by the last status the player reported, and throws
   * when there has been none.
   */
  async play(device: Device) {
    await this.#setPlaying(device, true);
  }

  /**
   * Stop a player, unless it is stopped already. Like `play` it goes by the
   * last status the player reported, and throws when there has been none.
   */
  async pause(device: Device) {
    await this.#setPlaying(device, false);
  }

  async #setPlaying(device: Device, playing: boolean) {
    const status = this.getStatus(device);
    if (status === undefined) {
      throw new Error(
        `no status heard from player ${device.id} yet; play and pause need to know whether it is playing`
      );
    }
    const pending = this.#pending.get(device.id);
    if (pending && Date.now() < pending.expiresAt) {
      if (pending.playing !== playing) {
        throw new Error(`player ${device.id} has not confirmed the previous toggle yet`);
      }
      await pending.sent;
      return;
    }
    if (isPlaying(status) === playing) {
      return;
    }

    // Reserve the toggle before yielding, including while the connect is in flight.
    const toggle = {
      playing,
      sent: this.#toggle(device, playing),
      expiresAt: Infinity,
    };
    this.#pending.set(device.id, toggle);
    try {
      await toggle.sent;
      toggle.expiresAt = Date.now() + PLAY_CONFIRMATION_MS;
      const latest = this.getStatus(device);
      if (
        this.#pending.get(device.id) === toggle &&
        latest &&
        isPlaying(latest) === playing
      ) {
        this.#pending.delete(device.id);
      }
    } catch (err) {
      if (this.#pending.get(device.id) === toggle) {
        this.#pending.delete(device.id);
      }
      throw err;
    }
  }

  /**
   * Send Stagehand SEEK forward command
   * @param press - true to start seek, false to release
   */
  seekForward(device: Device, press: boolean) {
    return this.transport(device, StagehandKey.SeekForward, press);
  }

  /**
   * Send Stagehand SEEK backward command
   * @param press - true to start seek, false to release
   */
  seekBackward(device: Device, press: boolean) {
    return this.transport(device, StagehandKey.SeekBackward, press);
  }

  /**
   * Send Stagehand SKIP track command
   * @param press - true to start skip, false to release
   */
  skip(device: Device, press: boolean) {
    return this.transport(device, StagehandKey.SkipForward, press);
  }

  /**
   * Send Stagehand preference write command (0x6b packet) to port 50002
   */
  async setPreference(
    device: Device,
    options: {onAir?: 'on' | 'off'; quantize?: number}
  ) {
    const p = makeStagehandPrefWritePacket(this.#hostDevice, options);
    await udpSend(this.#beatSocket, p, STATUS_PORT, device.ip.address);
  }
}
