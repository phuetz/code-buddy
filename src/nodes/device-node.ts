/**
 * Device Node System
 *
 * Manages paired device nodes (macOS, Linux, Android) with real transport
 * connections (SSH, ADB, local). Capabilities are auto-detected from
 * the connected device.
 */

import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { statSync } from 'node:fs';
import { logger } from '../utils/logger.js';
import type {
  DeviceCalendarEvent,
  DeviceTransport,
  ExecuteResult,
} from './transports/base-transport.js';
import { getPlatformCommands, type DevicePlatform } from './platform-commands.js';
import { readDeviceStoreFile, updateDeviceStoreFile } from '../utils/device-store-file.js';

// ============================================================================
// Types
// ============================================================================

export type DeviceType = 'macos' | 'linux' | 'android' | 'local';

export type DeviceCapability =
  | 'camera' | 'camera_list' | 'camera_snap'
  | 'screen_record' | 'screenshot'
  | 'location' | 'location_tracking'
  | 'notifications' | 'notification_send' | 'notification_list'
  | 'system_run' | 'system_info'
  | 'file_transfer' | 'file_browse'
  | 'contacts' | 'contacts_search'
  | 'calendar' | 'calendar_events'
  | 'sensors' | 'sensor_data'
  | 'battery' | 'network_info'
  | 'clipboard' | 'input_text'
  | 'app_list' | 'app_launch';

export type TransportType = 'ssh' | 'adb' | 'local';

export interface PairingToken {
  /** Cryptographically random token */
  token: string;
  /** When the token was created */
  createdAt: number;
  /** When the token expires (default: 5 minutes) */
  expiresAt: number;
  /** Whether the token has been consumed */
  consumed: boolean;
}

export interface DeviceNode {
  id: string;
  name: string;
  type: DeviceType;
  transportType: TransportType;
  capabilities: DeviceCapability[];
  paired: boolean;
  lastSeen: number;
  pairingId?: string;
  address?: string;
  port?: number;
  username?: string;
  keyPath?: string;
  /** Ephemeral pairing token (replaces static code) */
  pairingToken?: PairingToken;
}

export interface LocationCoords {
  lat: number;
  lon: number;
}

function validCoordinates(lat: unknown, lon: unknown): LocationCoords | null {
  const latitude = typeof lat === 'number'
    ? lat
    : typeof lat === 'string' && lat.trim() !== '' ? Number(lat) : Number.NaN;
  const longitude = typeof lon === 'number'
    ? lon
    : typeof lon === 'string' && lon.trim() !== '' ? Number(lon) : Number.NaN;
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return null;
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  return { lat: latitude, lon: longitude };
}

/** Parse only explicit, bounded coordinates; never turn an unreadable response into 0,0. */
export function parseLocationCoordinates(output: string): LocationCoords | null {
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>;
    const jsonCoordinates = validCoordinates(
      parsed.lat ?? parsed.latitude,
      parsed.lon ?? parsed.lng ?? parsed.longitude,
    );
    if (jsonCoordinates) return jsonCoordinates;
  } catch {
    // Some ADB providers return a labelled dumpsys line rather than JSON.
  }

  const labelled = output.match(
    /lat(?:itude)?\s*[=:]\s*(-?\d+(?:\.\d+)?)[\s,;]+(?:lon|lng|longitude)\s*[=:]\s*(-?\d+(?:\.\d+)?)/iu,
  );
  if (labelled) return validCoordinates(labelled[1], labelled[2]);

  const android = output.match(
    /\b(?:gps|fused|network)\s+(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)(?:\s|\])/iu,
  );
  return android ? validCoordinates(android[1], android[2]) : null;
}

const DEVICES_VERSION = 1;
/** Pairing token expiry: 5 minutes */
const PAIRING_TOKEN_TTL_MS = 5 * 60 * 1000;
/** Pairing token length in bytes (produces 32-char hex string) */
const PAIRING_TOKEN_BYTES = 16;

const CAPTURES = {
  cameraSnap: { capability: 'camera', prefix: 'snap', extension: 'jpg' },
  screenRecord: { capability: 'screen_record', prefix: 'screen', extension: 'mp4' },
  screenshot: { capability: 'screenshot', prefix: 'screenshot', extension: 'png' },
} as const;

function availableCapabilities(transport: TransportType, capabilities: DeviceCapability[]): DeviceCapability[] {
  return transport === 'adb' ? capabilities.filter(cap => cap !== 'camera' && cap !== 'camera_snap') : capabilities;
}

function devicesIn(data: Record<string, unknown>): DeviceNode[] {
  if (data.version !== DEVICES_VERSION || !Array.isArray(data.devices)) return [];
  return (data.devices as DeviceNode[]).filter(device => device && typeof device.id === 'string' && Array.isArray(device.capabilities));
}

function samePairing(a: DeviceNode, b: DeviceNode): boolean {
  return a.pairingId === b.pairingId && a.paired === b.paired && a.type === b.type &&
    a.transportType === b.transportType && a.address === b.address && a.port === b.port &&
    a.username === b.username && a.keyPath === b.keyPath && a.name === b.name;
}

// ============================================================================
// DeviceNodeManager
// ============================================================================

export class DeviceNodeManager {
  private static instance: DeviceNodeManager | null = null;
  private devices: Map<string, DeviceNode> = new Map();
  private transports: Map<string, DeviceTransport> = new Map();

  constructor(private readonly devicesFile = path.join(os.homedir(), '.codebuddy', 'devices.json')) {
    this.loadDevices();
  }

  static getInstance(): DeviceNodeManager {
    if (!DeviceNodeManager.instance) {
      DeviceNodeManager.instance = new DeviceNodeManager();
    }
    return DeviceNodeManager.instance;
  }

  static resetInstance(): void {
    DeviceNodeManager.instance = null;
  }

  // ==========================================================================
  // Persistence
  // ==========================================================================

  private loadDevices(): void {
    let records: DeviceNode[] = [];
    try {
      records = devicesIn(readDeviceStoreFile(this.devicesFile));
    } catch (error) {
      logger.debug('Failed to load paired devices', { error });
    }
    const previous = this.devices;
    this.devices = new Map(records.map(record => {
      const existing = previous.get(record.id);
      const capabilities = availableCapabilities(record.transportType, record.capabilities);
      if (existing && samePairing(existing, record) &&
          existing.capabilities.join(',') === capabilities.join(',')) return [record.id, existing];
      return [record.id, { ...record, capabilities }];
    }));
    for (const [id, transport] of this.transports) {
      if (this.devices.get(id) !== previous.get(id)) {
        this.transports.delete(id);
        void transport.disconnect().catch(() => {});
      }
    }
  }

  // ==========================================================================
  // Transport Management
  // ==========================================================================

  private async createTransport(device: DeviceNode): Promise<DeviceTransport> {
    switch (device.transportType) {
      case 'ssh': {
        const { SSHTransport } = await import('./transports/ssh-transport.js');
        return new SSHTransport({
          deviceId: device.id,
          name: device.name,
          address: device.address,
          port: device.port,
          username: device.username,
          keyPath: device.keyPath,
        });
      }
      case 'adb': {
        const { ADBTransport } = await import('./transports/adb-transport.js');
        return new ADBTransport({
          deviceId: device.id,
          name: device.name,
          address: device.address,
          port: device.port,
        });
      }
      case 'local': {
        const { LocalTransport } = await import('./transports/local-transport.js');
        return new LocalTransport();
      }
      default:
        throw new Error(`Unknown transport type: ${device.transportType}`);
    }
  }

  private async getTransport(device: DeviceNode): Promise<DeviceTransport | null> {
    this.loadDevices();
    if (this.devices.get(device.id) !== device) return null;
    const existing = this.transports.get(device.id);
    if (existing?.isConnected()) return existing;

    const transport = await this.createTransport(device);
    try {
      await transport.connect();
      // A different CLI may have removed or replaced the pairing during connect.
      this.loadDevices();
      if (this.devices.get(device.id) !== device) {
        await transport.disconnect();
        return null;
      }
      const concurrent = this.transports.get(device.id);
      if (concurrent?.isConnected()) {
        await transport.disconnect();
        this.loadDevices();
        return this.devices.get(device.id) === device && concurrent.isConnected() ? concurrent : null;
      }
      this.transports.set(device.id, transport);
      return transport;
    } catch (error) {
      await transport.disconnect().catch(() => {});
      throw error;
    }
  }

  // ==========================================================================
  // Device Pairing
  // ==========================================================================

  async pairDevice(
    id: string,
    name: string,
    transportType: TransportType,
    options: {
      address?: string;
      port?: number;
      username?: string;
      keyPath?: string;
    } = {}
  ): Promise<DeviceNode> {
    logger.info(`Pairing device: ${name} (${id}) via ${transportType}`);

    // Determine device type from transport
    let type: DeviceType;
    switch (transportType) {
      case 'adb': type = 'android'; break;
      case 'local': type = 'local'; break;
      default: type = 'macos'; break; // SSH defaults to macOS, refined by capability detection
    }

    const device: DeviceNode = {
      id,
      name,
      type,
      transportType,
      capabilities: [],
      paired: true,
      lastSeen: Date.now(),
      pairingId: crypto.randomUUID(),
      address: options.address,
      port: options.port,
      username: options.username,
      keyPath: options.keyPath,
    };

    const transport = await this.createTransport(device);
    try {
      await transport.connect();
      device.capabilities = availableCapabilities(transportType, await transport.getCapabilities());
      if (transportType === 'ssh') {
        const uname = await transport.execute('uname -s');
        if (uname.exitCode !== 0) throw new Error(`SSH platform check failed: ${uname.stderr}`);
        if (uname.stdout.trim().toLowerCase() === 'linux') device.type = 'linux';
      }
      if (!transport.isConnected()) throw new Error('Device disconnected during pairing');
      updateDeviceStoreFile(this.devicesFile, envelope => {
        envelope.devices = [...devicesIn(envelope).filter(entry => entry.id !== id), device];
        envelope.version = DEVICES_VERSION;
      });
    } catch (error) {
      await transport.disconnect().catch(() => {});
      throw error;
    }

    const previous = this.transports.get(id);
    this.devices.set(id, device);
    this.transports.set(id, transport);
    if (previous) void previous.disconnect().catch(() => {});
    logger.info(`Device paired with capabilities: ${device.capabilities.join(', ')}`, { id, name });
    return device;
  }

  unpairDevice(id: string): boolean {
    this.loadDevices();
    if (!this.devices.has(id)) return false;
    const removed = updateDeviceStoreFile(this.devicesFile, envelope => {
      const devices = devicesIn(envelope);
      const kept = devices.filter(device => device.id !== id);
      envelope.devices = kept;
      return kept.length < devices.length;
    });
    this.loadDevices();
    return removed;
  }

  getDevice(id: string): DeviceNode | undefined {
    this.loadDevices();
    return this.devices.get(id);
  }

  listDevices(): DeviceNode[] {
    this.loadDevices();
    return Array.from(this.devices.values());
  }

  listPairedDevices(): DeviceNode[] {
    return this.listDevices().filter(device => device.paired);
  }

  isDevicePaired(id: string): boolean {
    return this.getDevice(id)?.paired === true;
  }

  // ==========================================================================
  // Device Actions (using real transports)
  // ==========================================================================

  async cameraSnap(deviceId: string): Promise<string | null> {
    return this.capture(deviceId, 'cameraSnap');
  }

  async screenRecord(deviceId: string, duration = 10): Promise<string | null> {
    if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 2_147_473) return null;
    return this.capture(deviceId, 'screenRecord', duration);
  }

  async screenshot(deviceId: string): Promise<string | null> {
    return this.capture(deviceId, 'screenshot');
  }

  private async capture(deviceId: string, kind: keyof typeof CAPTURES, duration = 10): Promise<string | null> {
    const { capability, prefix, extension } = CAPTURES[kind];
    const device = this.getDevice(deviceId);
    if (!device?.capabilities.includes(capability)) {
      logger.warn(`Device ${deviceId} does not support ${capability}`);
      return null;
    }
    const commands = getPlatformCommands(this.toPlatform(device.type));
    if (!commands) return null;
    const transport = await this.getTransport(device);
    if (!transport) return null;

    const label = deviceId.replace(/[^\w.-]/g, '_').slice(0, 40);
    const file = `${prefix}-${label}-${crypto.randomUUID()}.${extension}`;
    const localPath = path.join(os.tmpdir(), file);
    let capturePath = localPath;
    if (transport.type === 'ssh') capturePath = path.posix.join('/tmp', file);
    if (transport.type === 'adb') {
      const directory = await transport.execute('printf "%s" "$TMPDIR"');
      const remoteTemp = directory.stdout;
      if (directory.exitCode !== 0 || !path.posix.isAbsolute(remoteTemp) ||
          remoteTemp.includes('\0') || /[\r\n]/.test(remoteTemp)) {
        logger.warn(`Android capture directory unavailable on ${deviceId}`);
        return null;
      }
      if (this.getDevice(deviceId) !== device) return null;
      capturePath = path.posix.join(remoteTemp, file);
    }
    const output = `'${capturePath.replace(/'/g, "'\\''")}'`;
    const result = kind === 'screenRecord'
      ? await transport.execute(commands.screenRecord(output, duration), { timeout: (duration + 10) * 1000 })
      : await transport.execute(commands[kind](output));
    if (result.exitCode !== 0) {
      logger.warn(`Capture failed on ${deviceId}: ${result.stderr}`);
      return null;
    }
    try {
      if (transport.type !== 'local') await transport.downloadFile(capturePath, localPath);
      const fileInfo = statSync(localPath, { throwIfNoEntry: false });
      if (!fileInfo?.isFile() || fileInfo.size === 0) throw new Error('The local capture is missing or empty');
    } catch (error) {
      logger.warn(`Capture could not be collected from ${deviceId}`, { error });
      return null;
    }
    device.lastSeen = Date.now();
    return localPath;
  }

  async getLocation(deviceId: string): Promise<LocationCoords | null> {
    const device = this.getDevice(deviceId);
    if (!device || !device.capabilities.includes('location')) {
      logger.warn(`Device ${deviceId} does not support location`);
      return null;
    }

    const transport = await this.getTransport(device);
    if (!transport) return null;

    const platform = this.toPlatform(device.type);
    const commands = getPlatformCommands(platform);
    if (!commands) return null;

    const result = await transport.execute(commands.getLocation());
    device.lastSeen = Date.now();
    if (result.exitCode !== 0) return null;
    const coordinates = parseLocationCoordinates(result.stdout);
    if (!coordinates) {
      logger.warn('Device location response was invalid', { deviceId });
    }
    return coordinates;
  }

  async getCalendarEvents(deviceId: string, days = 7): Promise<DeviceCalendarEvent[] | null> {
    const device = this.getDevice(deviceId);
    if (!device ||
      (!device.capabilities.includes('calendar') && !device.capabilities.includes('calendar_events'))) {
      logger.warn(`Device ${deviceId} does not support calendar events`);
      return null;
    }
    const transport = await this.getTransport(device);
    if (!transport?.getCalendarEvents) return null;
    const boundedDays = Number.isFinite(days)
      ? Math.max(1, Math.min(31, Math.trunc(days)))
      : 7;
    const events = await transport.getCalendarEvents(boundedDays);
    if (events) device.lastSeen = Date.now();
    return events;
  }

  sendNotification(deviceId: string, title: string, _body: string): boolean {
    const device = this.getDevice(deviceId);
    if (!device || !device.capabilities.includes('notifications')) {
      logger.warn(`Device ${deviceId} does not support notifications`);
      return false;
    }
    logger.info(`Sending notification to ${deviceId}: ${title}`);
    return true;
  }

  async systemRun(deviceId: string, command: string, timeout?: number): Promise<ExecuteResult | null> {
    const device = this.getDevice(deviceId);
    if (!device || !device.capabilities.includes('system_run')) {
      logger.warn(`Device ${deviceId} does not support system_run`);
      return null;
    }

    const transport = await this.getTransport(device);
    if (!transport) return null;

    const result = await transport.execute(command, { timeout });
    device.lastSeen = Date.now();
    return result;
  }

  /**
   * @deprecated Use generatePairingToken() instead for ephemeral cryptographic tokens.
   */
  generatePairingCode(): string {
    return this.generatePairingToken().token;
  }

  /**
   * Generate an ephemeral, cryptographically random pairing token.
   * Token auto-expires after PAIRING_TOKEN_TTL_MS (5 minutes).
   * Each call rotates any previous token for the same flow.
   */
  generatePairingToken(): PairingToken {
    const token: PairingToken = {
      token: crypto.randomBytes(PAIRING_TOKEN_BYTES).toString('hex'),
      createdAt: Date.now(),
      expiresAt: Date.now() + PAIRING_TOKEN_TTL_MS,
      consumed: false,
    };
    logger.debug(`Generated pairing token (expires in ${PAIRING_TOKEN_TTL_MS / 1000}s)`);
    return token;
  }

  /**
   * Validate a pairing token: checks expiry and single-use.
   */
  validatePairingToken(token: PairingToken, providedToken: string): boolean {
    if (token.consumed) {
      logger.warn('Pairing token already consumed');
      return false;
    }
    if (Date.now() > token.expiresAt) {
      logger.warn('Pairing token expired');
      return false;
    }
    // Timing-safe comparison
    const expected = Buffer.from(token.token, 'utf-8');
    const actual = Buffer.from(providedToken, 'utf-8');
    if (expected.length !== actual.length) {
      return false;
    }
    return crypto.timingSafeEqual(expected, actual);
  }

  /**
   * Consume a pairing token (mark as used, preventing replay).
   */
  consumePairingToken(token: PairingToken): void {
    token.consumed = true;
  }

  updateLastSeen(deviceId: string): boolean {
    const device = this.getDevice(deviceId);
    if (!device) return false;
    device.lastSeen = Date.now();
    return true;
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  private toPlatform(type: DeviceType): DevicePlatform {
    switch (type) {
      case 'macos': return 'macos';
      case 'linux': return 'linux';
      case 'android': return 'android';
      case 'local': return os.platform() === 'darwin' ? 'macos' : 'linux';
      default: return 'unknown';
    }
  }
}
