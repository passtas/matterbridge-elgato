import { isIP } from "node:net";

import {
  MatterbridgeDynamicPlatform,
  type PlatformConfig,
  type PlatformMatterbridge,
} from "matterbridge";
import type { AnsiLogger } from "matterbridge/logger";
import { fireAndForget } from "matterbridge/utils";

import {
  BATTERY_PROBE_ATTEMPTS,
  batteryPollEvery,
  colorDebounceMs,
  DISCOVERY_WINDOW_MS,
  type ManualDevice,
  manualDevices,
  mdnsEnabled,
  nextRetryDelayMs,
  pollIntervalMs,
  preserveSceneOnOff,
  REQUERY_INITIAL_MS,
  REQUERY_MAX_MS,
  RETRY_INITIAL_MS,
  RETRY_TICK_MS,
  SHUTDOWN_FLUSH_TIMEOUT_MS,
} from "./config.ts";
import {
  ELGATO_PORT,
  ElgatoClient,
  ElgatoHttpError,
  formatHost,
  parseHost,
} from "./elgato/client.ts";
import { ElgatoDiscovery, isMdnsName, normalizeName } from "./elgato/discovery.ts";
import { DeviceRegistry } from "./elgato/registry.ts";
import { advertisedModel, UnsupportedDevices, usesTlsTransport } from "./elgato/unsupported.ts";
import type {
  AccessoryInfo,
  BatteryInfo,
  DiscoveredService,
  LightCapability,
} from "./elgato/types.ts";
import { KeyLightDevice } from "./devices/keyLight.ts";
import { LightStripDevice } from "./devices/lightStrip.ts";
import type { SceneStore } from "./devices/scenes.ts";
import type { DeviceContext, ElgatoDevice } from "./devices/shared.ts";
import { detectCapability, deviceTypeName } from "./mapping.ts";
import { PluginStorage, type RememberedLight } from "./pluginStorage.ts";

const REQUIRED_MATTERBRIDGE_VERSION = "3.10.0";

export interface ProbeOptions {
  name?: string;
  instanceName?: string;
  model?: string;
  hostname?: string;
}

// `busy`: another probe of the same host or serial is running and will report for itself.
type ProbeOutcome =
  | { kind: "registered"; device: ElgatoDevice }
  | { kind: "known"; device: ElgatoDevice | undefined }
  | { kind: "unreachable"; error: Error }
  | { kind: "busy" }
  | { kind: "dropped" };

// PowerSource features are fixed once the endpoint is built, so a light whose battery
// probe goes unanswered is retried as a whole rather than built on a guess.
class BatteryProbeUnanswered extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BatteryProbeUnanswered";
  }
}

interface LightBuild {
  serial: string;
  deviceName: string;
  info: AccessoryInfo;
  client: ElgatoClient;
  capability: LightCapability;
  battery: BatteryInfo | undefined;
  offline: boolean;
}

export interface PendingProbe {
  host: string;
  options: ProbeOptions;
  retries: number;
  delayMs: number;
  dueAt: number;
}

export class ElgatoPlatform extends MatterbridgeDynamicPlatform {
  readonly registry = new DeviceRegistry();
  readonly devices = new Map<string, ElgatoDevice>();
  intervals: { interval: NodeJS.Timeout; callback: () => Promise<void> }[] = [];

  readonly #storage = new PluginStorage(this.log, () => this.context);
  readonly #unsupported = new UnsupportedDevices(this.log);
  readonly #sceneStore: SceneStore = {
    load: (serial) => this.#storage.sceneOf(serial),
    save: (serial, scene) => this.#storage.rememberScene(serial, scene),
  };
  #discovery: ElgatoDiscovery | undefined;
  // A light only announces itself when it joins the network, so one that was up but missed
  // the startup query would otherwise wait for its next reconnect.
  #requery: { delayMs: number; dueAt: number } | undefined;
  #probingHosts = new Set<string>();
  #probingSerials = new Set<string>();
  // Rejected by the white/black list, so mDNS announcements never re-probe them.
  #skippedHosts = new Set<string>();
  #skippedSerials = new Set<string>();
  #polling = false;
  #discoveryTasks: Promise<void>[] = [];
  // Keyed by mDNS instance name, so a light's IPv4 and `.local` announcements share an entry.
  readonly #pending = new Map<string, PendingProbe>();
  readonly #registeredKeys = new Set<string>();
  #manual: ManualDevice[] = [];
  readonly #hostnames = new Map<string, string>();
  readonly #relocating = new Map<string, { delayMs: number; dueAt: number }>();
  // Restored, not yet confirmed by serial; never polled, as the old address may be reused.
  readonly #unconfirmed = new Map<string, { delayMs: number; dueAt: number }>();
  #retrying = false;
  #configured = false;
  #stopped = false;
  readonly #batteryMisses = new Map<string, number>();

  // Tests swap in a fake bonjour.
  createDiscovery = (): ElgatoDiscovery => new ElgatoDiscovery();

  constructor(matterbridge: PlatformMatterbridge, log: AnsiLogger, config: PlatformConfig) {
    super(matterbridge, log, config);

    if (
      typeof this.verifyMatterbridgeVersion !== "function" ||
      !this.verifyMatterbridgeVersion(REQUIRED_MATTERBRIDGE_VERSION)
    ) {
      throw new Error(
        `This plugin requires Matterbridge version >= "${REQUIRED_MATTERBRIDGE_VERSION}". Please update Matterbridge from ${this.matterbridge.matterbridgeVersion} to the latest version in the frontend.`,
      );
    }

    this.log.info("Initializing the Elgato platform");
  }

  get unsupportedCount(): number {
    return this.#unsupported.count;
  }

  get pendingRetries(): Map<string, PendingProbe> {
    return new Map([...this.#pending].map(([key, entry]) => [key, { ...entry }]));
  }

  override async onStart(reason?: string): Promise<void> {
    this.log.info(`onStart called with reason: ${reason ?? "none"}`);
    this.#stopped = false;
    await this.ready;
    await this.clearSelect();
    await this.#storage.load();

    this.#manual = manualDevices(this.config);
    const manual = this.#manual.map((device) => ({
      ...device,
      hostname: parseHost(device.host).host,
    }));
    const browse = mdnsEnabled(this.config);
    // A `.local` host needs the mDNS socket even with browsing off: a container cannot
    // resolve the name (docs/how-it-works.md, "Addresses from mDNS").
    if (browse || manual.some((device) => isMdnsName(device.hostname))) {
      this.#discovery = this.createDiscovery();
      this.#discovery.on("warning", (error) => {
        this.log.warn(`mDNS socket failed, .local names will not be looked up: ${error.message}`);
      });
      this.#discovery.startResolver();
    }

    // Before browsing starts, so a light's configured name wins over its mDNS one.
    for (const { host, name, hostname } of manual) {
      await this.addDeviceByHost(host, {
        ...(name === undefined ? {} : { name }),
        ...(isMdnsName(hostname) ? { hostname } : {}),
      });
    }

    if (browse && this.#discovery) {
      this.#discovery.on("up", (service) => {
        this.#trackDiscovery(this.addDiscoveredService(service));
      });
      this.#discovery.on("down", (service) => {
        // The endpoint stays; the poll loop flips `reachable`.
        this.log.debug(`mDNS: ${service.instanceName} at ${service.host} went down`);
      });
      this.#discovery.start();
      this.#requery = { delayMs: REQUERY_INITIAL_MS, dueAt: Date.now() + REQUERY_INITIAL_MS };
      await new Promise((resolve) => setTimeout(resolve, DISCOVERY_WINDOW_MS));
      await this.#settleDiscovery();
    } else {
      this.log.debug("mDNS discovery disabled by config");
    }

    const restored = await this.#restoreRemembered();
    const unsupported = this.#unsupported.count;
    this.log.notice(
      `Discovered ${this.devices.size - restored} Elgato device(s)` +
        (unsupported > 0 ? ` and ${unsupported} unsupported` : "") +
        (restored > 0 ? `, and kept ${restored} known one(s) that did not answer` : ""),
    );
  }

  // A light missing from the aggregator at startup loses its room in Google Home (#15).
  async #restoreRemembered(): Promise<number> {
    let restored = 0;
    for (const [serial, light] of this.#storage.lights()) {
      if (this.#stopped) break;
      if (this.registry.has(serial) || this.#skippedSerials.has(serial)) continue;
      const client = new ElgatoClient(light.address, { port: light.port });
      const host = formatHost(light.address, light.port);
      const deviceName =
        this.#storage.nameOf(serial) ||
        light.info.displayName ||
        `${light.info.productName} ${serial}`;
      this.setSelectDevice(serial, deviceName, client.baseUrl, "wifi");
      if (!this.validateDevice([deviceName, serial])) {
        this.#skippedSerials.add(serial);
        continue;
      }
      if (light.hostname !== undefined) this.#hostnames.set(serial, light.hostname);
      // Set before the build, so a probe answering during registerDevice confirms it.
      this.#unconfirmed.set(serial, { delayMs: RETRY_INITIAL_MS, dueAt: Date.now() });
      await this.#buildLight({
        serial,
        deviceName,
        info: light.info,
        client,
        capability: light.capability,
        battery: light.battery,
        offline: true,
      });
      restored += 1;
      this.log.notice(
        `${deviceName} (${serial}) did not answer, keeping it on the bridge as unreachable ` +
          `until it does (last seen at ${host})`,
      );
    }
    return restored;
  }

  override async onConfigure(): Promise<void> {
    await super.onConfigure();
    for (const [serial, device] of this.devices) {
      if (this.#unconfirmed.has(serial)) continue;
      await device.seed();
    }
    this.#configured = true;
    const interval = pollIntervalMs(this.config);
    this.addInterval(() => this.pollAll(), interval);
    // Its own timer: a retry can take the full 5 s HTTP timeout, and polling must not wait.
    this.addInterval(() => this.retryPending(), RETRY_TICK_MS);
    this.log.info(`Polling ${this.devices.size} device(s) every ${interval} ms`);
  }

  override async onShutdown(reason?: string): Promise<void> {
    this.#stopped = true;
    this.#configured = false;
    this.clearIntervals();
    this.#pending.clear();
    this.#relocating.clear();
    this.#unconfirmed.clear();
    this.#discovery?.stop();
    this.#discovery = undefined;
    this.#requery = undefined;
    // Bounded, so a wedged device cannot hold the bridge's shutdown open.
    let flushTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([...this.devices.values()].map((device) => device.flush())),
      new Promise((resolve) => {
        flushTimer = setTimeout(resolve, SHUTDOWN_FLUSH_TIMEOUT_MS);
        flushTimer.unref();
      }),
    ]).catch((error: unknown) => this.log.warn(`Shutdown flush failed: ${String(error)}`));
    clearTimeout(flushTimer);
    for (const device of this.devices.values()) device.dispose();
    await super.onShutdown(reason);
    this.log.info(`onShutdown called with reason: ${reason ?? "none"}`);
    if (this.config.unregisterOnShutdown === true) await this.unregisterAllDevices(500);
  }

  // Skips a tick while the last one runs: two dead lights at a 5 s HTTP timeout overrun
  // the 3 s interval. Sequential, since the lights serialize requests anyway.
  async pollAll(): Promise<void> {
    if (this.#polling) {
      this.log.debug("Poll still running, skipping this tick");
      return;
    }
    this.#polling = true;
    try {
      for (const [serial, device] of this.devices) {
        if (this.#unconfirmed.has(serial)) continue;
        await device.poll();
      }
    } finally {
      this.#polling = false;
    }
  }

  async addDiscoveredService(service: DiscoveredService): Promise<void> {
    // The same string a manual `devices` entry would use: the port shows only when not 9123.
    const host = formatHost(service.host, service.port);
    this.log.debug(`mDNS: ${service.instanceName} at ${host}`);
    if (usesTlsTransport(service)) {
      this.#unsupported.note(host, advertisedModel(service.txt), { permanent: true });
      this.#pending.delete(service.instanceName);
      return;
    }
    // A `devices` light announced before its retry must still get its configured name, or
    // controllers see a new device after a restart (docs/matterbridge-api-cheatsheet.md §3).
    const manual = this.#manualEntryFor(service);
    const device = await this.addDeviceByHost(host, {
      instanceName: service.instanceName,
      model: advertisedModel(service.txt),
      ...(service.hostname === undefined ? {} : { hostname: service.hostname }),
      ...(manual?.name === undefined ? {} : { name: manual.name }),
    });
    if (device && manual) {
      this.#pending.delete(manual.host);
      this.#registeredKeys.add(manual.host);
    }
  }

  #manualEntryFor(service: DiscoveredService): ManualDevice | undefined {
    const names = new Set(
      [service.host, service.hostname].flatMap((name) => (name ? [normalizeName(name)] : [])),
    );
    const port = service.port || ELGATO_PORT;
    return this.#manual.find((entry) => {
      // Whatever answers at a registered entry's address now is another light on a reused lease.
      if (this.#registeredKeys.has(entry.host)) return false;
      const configured = parseHost(entry.host);
      return (configured.port ?? ELGATO_PORT) === port && names.has(normalizeName(configured.host));
    });
  }

  async addDeviceByHost(
    host: string,
    options: ProbeOptions = {},
  ): Promise<ElgatoDevice | undefined> {
    const key = options.instanceName ?? host;
    const { outcome, tried } = await this.#probeWithFallback(host, options);
    switch (outcome.kind) {
      case "unreachable": {
        const message = `Could not add the Elgato device at ${tried}: ${outcome.error.message}`;
        // Registered meanwhile under another address (its IPv4 `up` won the race).
        if (this.#registeredKeys.has(key)) {
          this.log.debug(message);
          return undefined;
        }
        if (this.#pending.has(key)) this.log.debug(message);
        else this.log.error(message);
        this.#queueRetry(key, host, options);
        return undefined;
      }
      case "busy":
        return undefined;
      case "registered":
      case "known":
        this.#pending.delete(key);
        this.#registeredKeys.add(key);
        return outcome.device;
      default:
        this.#pending.delete(key);
        return undefined;
    }
  }

  async retryPending(options: { force?: boolean } = {}): Promise<void> {
    if (this.#retrying || this.#stopped) return;
    this.#retrying = true;
    try {
      const now = Date.now();
      const due = [...this.#pending].filter(
        ([, entry]) => options.force === true || entry.dueAt <= now,
      );
      const force = options.force === true;
      this.#requeryIfDue(now);
      await Promise.all([
        ...due.map(([key, entry]) => this.#retry(key, entry)),
        ...this.#lostDevices(now, force).map((serial) => this.#relocate(serial)),
        ...this.#dueUnconfirmed(now, force).map((serial) => this.#reclaim(serial)),
      ]);
    } finally {
      this.#retrying = false;
    }
  }

  #requeryIfDue(now: number): void {
    if (!this.#requery || now < this.#requery.dueAt) return;
    this.#discovery?.refresh();
    this.#requery.delayMs = Math.min(this.#requery.delayMs * 2, REQUERY_MAX_MS);
    this.#requery.dueAt = now + this.#requery.delayMs;
  }

  // bonjour-service never reports an address change (docs/how-it-works.md, "Addresses from
  // mDNS"), so a new lease is only noticed by looking the name up again.
  #lostDevices(now: number, force: boolean): string[] {
    const due: string[] = [];
    for (const [serial, device] of this.devices) {
      if (this.#unconfirmed.has(serial)) continue;
      const host = this.registry.get(serial)?.client.host;
      if (device.reachable || host === undefined || isIP(host) === 0) {
        this.#relocating.delete(serial);
        continue;
      }
      if (!this.#hostnames.has(serial) || !this.#discovery) continue;
      let state = this.#relocating.get(serial);
      if (!state) {
        state = { delayMs: RETRY_INITIAL_MS, dueAt: now };
        this.#relocating.set(serial, state);
      }
      if (force || state.dueAt <= now) due.push(serial);
    }
    return due;
  }

  async #relocate(serial: string): Promise<void> {
    const hostname = this.#hostnames.get(serial);
    const state = this.#relocating.get(serial);
    if (hostname === undefined || !state || !this.#discovery) return;
    const address = await this.#discovery.resolve(hostname);
    if (this.#stopped) return;
    const record = this.registry.get(serial);
    if (address !== undefined && record && address !== record.client.host) {
      // Move only once the new address answers with this serial: a cached record can be
      // stale, and another light can hold a reused lease.
      const host = formatHost(address, record.client.port);
      try {
        const info = await new ElgatoClient(address, {
          port: record.client.port,
        }).getAccessoryInfo();
        if (!this.#stopped && info.serialNumber === serial) {
          await this.#refreshKnownDevice(serial, address, host, info.displayName);
          this.#relocating.delete(serial);
          return;
        }
        this.log.debug(
          `${hostname} points at ${host}, but ${info.serialNumber} answers there, not ${serial}`,
        );
      } catch (error) {
        this.log.debug(
          `${hostname} points at ${host}, which does not answer: ${(error as Error).message}`,
        );
      }
    }
    if (this.#stopped) return;
    state.dueAt = Date.now() + state.delayMs;
    state.delayMs = nextRetryDelayMs(state.delayMs);
    this.log.debug(`Device ${serial} is still not answering, and ${hostname} has not moved`);
  }

  #dueUnconfirmed(now: number, force: boolean): string[] {
    return [...this.#unconfirmed]
      .filter(([, state]) => force || state.dueAt <= now)
      .map(([serial]) => serial);
  }

  // The hostname is never passed to #probe: it would be filed under whichever light answered.
  async #reclaim(serial: string): Promise<void> {
    const state = this.#unconfirmed.get(serial);
    const record = this.registry.get(serial);
    if (!state || !record) return;
    const still = (): boolean => !this.#stopped && this.#unconfirmed.get(serial) === state;
    await this.#probe(formatHost(record.client.host, record.client.port), {});
    const hostname = this.#hostnames.get(serial);
    if (still() && hostname !== undefined && this.#discovery) {
      const address = await this.#discovery.resolve(hostname);
      if (still() && address !== undefined && address !== record.client.host) {
        await this.#probe(formatHost(address, record.client.port), {});
      }
    }
    if (!still()) return;
    state.dueAt = Date.now() + state.delayMs;
    state.delayMs = nextRetryDelayMs(state.delayMs);
    this.log.debug(`${record.serial} has not answered since the bridge started`);
  }

  async #retry(key: string, entry: PendingProbe): Promise<void> {
    // Never ours to retry: a list rejection is final, and an MK.2 has its own timer.
    if (this.#skippedHosts.has(entry.host) || this.#unsupported.has(entry.host)) {
      this.#pending.delete(key);
      return;
    }

    entry.retries += 1;
    const { outcome, tried: host } = await this.#probeWithFallback(entry.host, entry.options);
    // An announcement, or shutdown, may have settled this light while the probe was out.
    if (this.#stopped || this.#pending.get(key) !== entry) return;
    switch (outcome.kind) {
      case "unreachable":
        entry.delayMs = nextRetryDelayMs(entry.delayMs);
        entry.dueAt = Date.now() + entry.delayMs;
        this.log.debug(
          `Retry ${entry.retries} of the Elgato device at ${host} failed, next in ` +
            `${entry.delayMs} ms: ${outcome.error.message}`,
        );
        return;
      case "busy":
        return;
      case "registered":
        this.#pending.delete(key);
        this.#registeredKeys.add(key);
        this.log.info(
          `Added the Elgato device at ${host} after ${entry.retries} ` +
            `${entry.retries === 1 ? "retry" : "retries"}`,
        );
        return;
      case "known":
        this.#pending.delete(key);
        this.#registeredKeys.add(key);
        return;
      default:
        this.#pending.delete(key);
    }
  }

  #queueRetry(key: string, host: string, options: ProbeOptions): void {
    if (this.#stopped) return;
    const existing = this.#pending.get(key);
    if (existing) {
      // Same light, possibly a newer address: keep its place in the backoff.
      existing.host = host;
      existing.options = options;
      return;
    }
    this.#pending.set(key, {
      host,
      options,
      retries: 0,
      delayMs: RETRY_INITIAL_MS,
      dueAt: Date.now() + RETRY_INITIAL_MS,
    });
  }

  // The name goes first, so a resolver with nss-mdns keeps the light on it across moves; in a
  // container it fails at once (docs/how-it-works.md, "Addresses from mDNS").
  async #probeWithFallback(
    host: string,
    options: ProbeOptions,
  ): Promise<{ outcome: ProbeOutcome; tried: string }> {
    const outcome = await this.#probe(host, options);
    if (outcome.kind !== "unreachable" || options.hostname === undefined || !this.#discovery) {
      return { outcome, tried: host };
    }
    const address = await this.#discovery.resolve(options.hostname);
    if (address === undefined || this.#stopped) return { outcome, tried: host };
    const resolved = formatHost(address, parseHost(host).port);
    if (resolved === host) return { outcome, tried: host };
    return { outcome: await this.#probe(resolved, options), tried: resolved };
  }

  async #probe(host: string, options: ProbeOptions): Promise<ProbeOutcome> {
    if (this.#skippedHosts.has(host) || this.#unsupported.has(host)) return { kind: "dropped" };
    if (this.#probingHosts.has(host)) return { kind: "busy" };
    this.#probingHosts.add(host);
    let claimedSerial: string | undefined;
    try {
      const { host: address, port } = parseHost(host);
      const client = new ElgatoClient(address, { port });
      const info = await client.getAccessoryInfo();
      const serial = info.serialNumber;
      if (this.#stopped) return { kind: "dropped" };

      if (this.#skippedSerials.has(serial)) {
        this.#skippedHosts.add(host);
        return { kind: "dropped" };
      }

      // Checked after the await: one light can announce an IPv4 `up` and an `srv-update`
      // at once, and both would reach registerDevice.
      if (this.registry.has(serial)) {
        if (options.hostname !== undefined) this.#hostnames.set(serial, options.hostname);
        return {
          kind: "known",
          device: await this.#refreshKnownDevice(serial, address, host, info.displayName),
        };
      }
      if (this.#probingSerials.has(serial)) return { kind: "busy" };
      this.#probingSerials.add(serial);
      claimedSerial = serial;

      const device = await this.#registerLight(host, client, info, options);
      return device ? { kind: "registered", device } : { kind: "dropped" };
    } catch (error) {
      // Before the MK.2 check: a dropped battery probe can look like an empty reply.
      if (error instanceof BatteryProbeUnanswered) return { kind: "unreachable", error };
      if (error instanceof ElgatoHttpError && error.status === 0) {
        // An MK.2 closes the socket without answering; not proof alone, so retried later.
        if (error.emptyReply) {
          this.#unsupported.note(host, options.model ?? deviceTypeName(undefined), {
            permanent: false,
          });
          return { kind: "dropped" };
        }
        return { kind: "unreachable", error };
      }
      this.log.error(`Could not add the Elgato device at ${host}: ${(error as Error).message}`);
      return { kind: "dropped" };
    } finally {
      this.#probingHosts.delete(host);
      if (claimedSerial !== undefined) this.#probingSerials.delete(claimedSerial);
    }
  }

  async #registerLight(
    host: string,
    client: ElgatoClient,
    info: AccessoryInfo,
    options: ProbeOptions,
  ): Promise<ElgatoDevice | undefined> {
    const serial = info.serialNumber;
    const light = (await client.getLights()).lights[0];
    // Shut down meanwhile: the aggregator is going away.
    if (this.#stopped) return undefined;
    if (!light) {
      this.log.error(`The Elgato device at ${host} reported no lights, skipping it`);
      return undefined;
    }
    const capability = detectCapability(light);
    // The first name seen for a serial feeds `uniqueId` (docs/matterbridge-api-cheatsheet.md §3).
    const deviceName =
      options.name ??
      this.#storage.nameOf(serial) ??
      (info.displayName || options.instanceName || `${info.productName} ${serial}`);

    this.setSelectDevice(serial, deviceName, client.baseUrl, "wifi");
    if (!this.validateDevice([deviceName, serial])) {
      this.#skippedHosts.add(host);
      this.#skippedSerials.add(serial);
      return undefined;
    }

    // Before the endpoint exists: matter.js fixes the PowerSource features at build.
    const battery = await this.#probeBattery(client, serial, deviceName);
    if (this.#stopped) return undefined;
    if (options.hostname !== undefined) this.#hostnames.set(serial, options.hostname);
    // Restored while this probe was out: confirm that endpoint rather than build a second.
    if (this.registry.has(serial)) {
      return this.#refreshKnownDevice(serial, client.host, host, info.displayName);
    }
    const device = await this.#buildLight({
      serial,
      deviceName,
      info,
      client,
      capability,
      battery,
      offline: false,
    });
    await this.#storage.rememberName(serial, deviceName);
    await this.#rememberLight(serial);
    // A late light missed onConfigure's seeding pass (docs/matterbridge-api-cheatsheet.md §2).
    if (this.#configured) await device.seed();
    this.log.notice(
      `Registered ${deviceTypeName(info.hardwareBoardType)} "${deviceName}" (${serial}) at ${host} as ${
        capability === "ct" ? "colorTemperatureLight" : "extendedColorLight"
      }${battery === undefined ? "" : ` with its battery at ${Math.round(battery.level)} %`}`,
    );
    return device;
  }

  async #buildLight(build: LightBuild): Promise<ElgatoDevice> {
    const { serial, deviceName, info, client, capability, battery, offline } = build;
    const context: DeviceContext = {
      serial,
      deviceName,
      info,
      client,
      log: this.log,
      vendorId: this.matterbridge.aggregatorVendorId,
      debug: this.config.debug === true,
      colorDebounceMs: colorDebounceMs(this.config),
      offline,
      ...(battery === undefined
        ? {}
        : { battery, batteryPollEvery: batteryPollEvery(this.config) }),
    };
    const device =
      capability === "ct"
        ? new KeyLightDevice(context)
        : new LightStripDevice({
            ...context,
            sceneStore: this.#sceneStore,
            preserveSceneOnOff: preserveSceneOnOff(this.config),
          });

    this.registry.add({
      serial,
      client,
      info,
      capability,
      ...(battery === undefined ? {} : { battery }),
    });
    this.devices.set(serial, device);
    await this.registerDevice(device.endpoint);
    // The name is pinned; the label still follows a rename in the Elgato app.
    await device.refreshLabel(info.displayName);
    return device;
  }

  async #rememberLight(serial: string): Promise<void> {
    const record = this.registry.get(serial);
    if (!record) return;
    const hostname = this.#hostnames.get(serial);
    const light: RememberedLight = {
      address: record.client.host,
      port: record.client.port,
      ...(hostname === undefined ? {} : { hostname }),
      info: record.info,
      capability: record.capability,
      ...(record.battery === undefined ? {} : { battery: record.battery }),
    };
    await this.#storage.rememberLight(serial, light);
  }

  async #probeBattery(
    client: ElgatoClient,
    serial: string,
    deviceName: string,
  ): Promise<BatteryInfo | undefined> {
    try {
      const battery = await client.probeBattery();
      this.#batteryMisses.delete(serial);
      if (battery === undefined) this.log.debug(`${deviceName} has no battery`);
      return battery;
    } catch (error) {
      const misses = (this.#batteryMisses.get(serial) ?? 0) + 1;
      const message = (error as Error).message;
      if (misses < BATTERY_PROBE_ATTEMPTS) {
        this.#batteryMisses.set(serial, misses);
        throw new BatteryProbeUnanswered(
          `${deviceName} did not answer its battery probe (${misses}/${BATTERY_PROBE_ATTEMPTS}): ${message}`,
        );
      }
      this.#batteryMisses.delete(serial);
      this.log.warn(
        `${deviceName}: battery not read after ${misses} tries (${message}). ` +
          "Adding it without a battery; restart the plugin to ask again.",
      );
      return undefined;
    }
  }

  async #refreshKnownDevice(
    serial: string,
    address: string,
    host: string,
    displayName: string,
  ): Promise<ElgatoDevice | undefined> {
    if (!this.registry.has(serial)) return undefined;
    if (this.registry.updateHost(serial, address)) {
      this.log.notice(`Device ${serial} is now at ${host}`);
    }
    const device = this.devices.get(serial);
    await device?.refreshLabel(displayName);
    if (this.#unconfirmed.delete(serial)) {
      device?.confirmIdentity();
      this.log.info(`${device?.deviceName ?? serial} (${serial}) answered at ${host}`);
      if (this.#configured) await device?.seed();
    }
    await this.#rememberLight(serial);
    return device;
  }

  #trackDiscovery(task: Promise<void>): void {
    this.#discoveryTasks.push(
      task.catch((error: unknown) => {
        this.log.error(`Discovery task failed: ${(error as Error).message}`);
      }),
    );
  }

  // Loops because a task can start further discovery tasks.
  async #settleDiscovery(): Promise<void> {
    while (this.#discoveryTasks.length > 0) {
      const tasks = this.#discoveryTasks;
      this.#discoveryTasks = [];
      await Promise.all(tasks);
    }
  }

  addInterval(callback: () => Promise<void>, intervalTime: number): NodeJS.Timeout {
    const interval = setInterval(
      () => fireAndForget(callback(), this.log, "Failed to execute interval callback"),
      intervalTime,
    );
    this.intervals.push({ interval, callback });
    return interval;
  }

  async executeIntervals(times: number, pauseTime = 0): Promise<void> {
    for (let i = 0; i < times; i += 1) {
      for (const { callback } of this.intervals) await callback();
      if (pauseTime > 0) await new Promise((resolve) => setTimeout(resolve, pauseTime));
    }
  }

  clearIntervals(): void {
    for (const { interval } of this.intervals) clearInterval(interval);
    this.intervals = [];
  }
}
