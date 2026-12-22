// bonjour-service never revisits a service's addresses, so this listens on its socket and sends
// A queries itself (docs/how-it-works.md, "Addresses from mDNS").

import { EventEmitter } from "node:events";
import { isIP } from "node:net";

import { Bonjour, type Service } from "bonjour-service";

import type { DiscoveredService } from "./types.ts";

export const ELGATO_SERVICE_TYPE = "elg";

export const RESOLVE_TIMEOUT_MS = 2000;
// A light does not repeat an answer within 1 s of its last one (RFC 6762 §6), so ask twice.
export const REQUERY_AFTER_MS = 1000;
export const ADDRESS_CACHE_MAX_MS = 2 * 60_000;
const ADDRESS_CACHE_MAX_ENTRIES = 256;

// The lights publish only link-local IPv6, which needs a scope id.
export const pickAddress = (service: Pick<Service, "addresses" | "host">): string | undefined => {
  const ipv4 = service.addresses?.find((address) => address.includes("."));
  if (ipv4) return ipv4;
  const routable = service.addresses?.find((address) => !address.toLowerCase().startsWith("fe80"));
  return routable ?? service.host;
};

export const toDiscoveredService = (service: Service): DiscoveredService | undefined => {
  const host = pickAddress(service);
  if (!host) return undefined;
  return {
    instanceName: service.name,
    host,
    ...(service.host ? { hostname: service.host } : {}),
    port: service.port,
    txt: (service.txt ?? {}) as DiscoveredService["txt"],
  };
};

interface MdnsRecord {
  name: string;
  type: string;
  ttl?: number;
  data: unknown;
}

interface MdnsPacket {
  answers?: MdnsRecord[];
  additionals?: MdnsRecord[];
}

type ResponseListener = (packet: MdnsPacket) => void;

type ErrorListener = (error: Error) => void;

interface MdnsSocket {
  query(name: string, type: string): void;
  on(event: "response", listener: ResponseListener): unknown;
  on(event: "error", listener: ErrorListener): unknown;
  removeListener(event: "response", listener: ResponseListener): unknown;
  removeListener(event: "error", listener: ErrorListener): unknown;
}

// `server` is private in bonjour-service 1.4.4's types but a plain property; checked by shape so
// a release that moves it costs the A query, not the process.
const mdnsSocketOf = (bonjour: object): MdnsSocket | undefined => {
  const mdns = (bonjour as { server?: { mdns?: Partial<MdnsSocket> } }).server?.mdns;
  if (
    typeof mdns?.query !== "function" ||
    typeof mdns.on !== "function" ||
    typeof mdns.removeListener !== "function"
  ) {
    return undefined;
  }
  return mdns as MdnsSocket;
};

export const normalizeName = (name: string): string => name.replace(/\.$/u, "").toLowerCase();

const ipv4Records = (packet: MdnsPacket): (MdnsRecord & { data: string })[] =>
  [...(packet.answers ?? []), ...(packet.additionals ?? [])].filter(
    (record): record is MdnsRecord & { data: string } =>
      record.type === "A" && typeof record.data === "string" && isIP(record.data) === 4,
  );

export const isMdnsName = (host: string): boolean =>
  isIP(host) === 0 && normalizeName(host).endsWith(".local");

export type BonjourLike = Pick<Bonjour, "find" | "destroy">;

export interface ElgatoDiscoveryOptions {
  createBonjour?: () => BonjourLike;
  resolveTimeoutMs?: number;
  now?: () => number;
}

export interface DiscoveryEvents {
  up: [service: DiscoveredService];
  down: [service: DiscoveredService];
  warning: [error: Error];
}

export class ElgatoDiscovery extends EventEmitter<DiscoveryEvents> {
  readonly #createBonjour: () => BonjourLike;
  readonly #resolveTimeoutMs: number;
  readonly #now: () => number;
  #bonjour: BonjourLike | undefined;
  #browser: ReturnType<Bonjour["find"]> | undefined;
  #socket: MdnsSocket | undefined;
  // The same socket while lookups work; a socket error clears it.
  #mdns: MdnsSocket | undefined;
  // A light sends its A record before the PTR, so a name-only `up` usually finds it here.
  readonly #addresses = new Map<string, { address: string; expiresAt: number }>();
  readonly #remember: ResponseListener = (packet) => {
    for (const record of ipv4Records(packet)) {
      const name = normalizeName(record.name);
      this.#addresses.delete(name);
      // TTL 0 is a goodbye.
      if (record.ttl === 0) continue;
      const ttlMs = (record.ttl ?? Number.POSITIVE_INFINITY) * 1000;
      this.#addresses.set(name, {
        address: record.data,
        expiresAt: this.#now() + Math.min(ttlMs, ADDRESS_CACHE_MAX_MS),
      });
      if (this.#addresses.size > ADDRESS_CACHE_MAX_ENTRIES) {
        const oldest = this.#addresses.keys().next().value;
        if (oldest !== undefined) this.#addresses.delete(oldest);
      }
    }
  };
  readonly #onSocketError: ErrorListener = (error) => {
    // The `error` listener stays on, so later errors are swallowed too.
    this.#socket?.removeListener("response", this.#remember);
    this.#mdns = undefined;
    this.#addresses.clear();
    for (const { finish } of this.#resolving.values()) finish(undefined);
    this.emit("warning", error);
  };
  // So an `up` and an `srv-update` share one A query.
  readonly #resolving = new Map<
    string,
    { promise: Promise<string | undefined>; finish: (address: string | undefined) => void }
  >();

  constructor(options: ElgatoDiscoveryOptions = {}) {
    super();
    this.#createBonjour = options.createBonjour ?? (() => new Bonjour());
    this.#resolveTimeoutMs = options.resolveTimeoutMs ?? RESOLVE_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
  }

  startResolver(): BonjourLike {
    if (this.#bonjour) return this.#bonjour;
    this.#bonjour = this.#createBonjour();
    this.#socket = mdnsSocketOf(this.#bonjour);
    this.#mdns = this.#socket;
    // bonjour-service leaves multicast-dns's `error` (5353 taken) unhandled, which would crash us.
    this.#socket?.on("error", this.#onSocketError);
    this.#socket?.on("response", this.#remember);
    return this.#bonjour;
  }

  start(): void {
    if (this.#browser) return;
    this.#browser = this.startResolver().find({ type: ELGATO_SERVICE_TYPE, protocol: "tcp" });

    const announce = (service: Service) => {
      this.#announce(service);
    };
    this.#browser.on("up", announce);
    this.#browser.on("down", (service: Service) => {
      const discovered = toDiscoveredService(service);
      if (discovered) this.emit("down", discovered);
    });
    // Only the SRV target or port; an address change raises no event at all.
    this.#browser.on("srv-update", announce);
  }

  refresh(): void {
    this.#browser?.update();
  }

  resolve(hostname: string): Promise<string | undefined> {
    const key = normalizeName(hostname);
    const cached = this.#addresses.get(key);
    if (cached && cached.expiresAt > this.#now()) return Promise.resolve(cached.address);
    if (cached) this.#addresses.delete(key);
    const inFlight = this.#resolving.get(key);
    if (inFlight) return inFlight.promise;
    const mdns = this.#mdns;
    if (!mdns) return Promise.resolve(undefined);

    const ask = (): void => {
      try {
        mdns.query(hostname, "A");
      } catch {
        finish(undefined);
      }
    };
    let finish: (address: string | undefined) => void = () => undefined;
    const promise = new Promise<string | undefined>((resolve) => {
      const onResponse: ResponseListener = (packet) => {
        const record = ipv4Records(packet).find(
          (candidate) => normalizeName(candidate.name) === key,
        );
        if (record) finish(record.data);
      };
      const requery = setTimeout(ask, Math.min(REQUERY_AFTER_MS, this.#resolveTimeoutMs / 2));
      const timer = setTimeout(() => {
        finish(undefined);
      }, this.#resolveTimeoutMs);
      finish = (address) => {
        clearTimeout(requery);
        clearTimeout(timer);
        mdns.removeListener("response", onResponse);
        this.#resolving.delete(key);
        resolve(address);
      };
      mdns.on("response", onResponse);
    });
    this.#resolving.set(key, { promise, finish });
    ask();
    return promise;
  }

  stop(): void {
    this.#detachSocket();
    for (const { finish } of this.#resolving.values()) finish(undefined);
    this.#browser?.stop();
    this.#browser = undefined;
    this.#bonjour?.destroy();
    this.#bonjour = undefined;
  }

  #detachSocket(): void {
    this.#socket?.removeListener("response", this.#remember);
    this.#socket?.removeListener("error", this.#onSocketError);
    this.#socket = undefined;
    this.#mdns = undefined;
    this.#addresses.clear();
  }

  // A name-only announcement waits for an A answer, and keeps the name (nss-mdns) if none comes.
  #announce(service: Service): void {
    const discovered = toDiscoveredService(service);
    if (!discovered) return;
    if (isIP(discovered.host) !== 0) {
      this.emit("up", discovered);
      return;
    }
    const hostname = discovered.host;
    void this.resolve(hostname).then((address) => {
      if (!this.#bonjour) return;
      this.emit("up", { ...discovered, host: address ?? hostname });
    });
  }
}
