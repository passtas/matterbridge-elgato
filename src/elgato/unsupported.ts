// Key Light Air MK.2 and newer speak mutual-TLS, not HTTP (docs/how-it-works.md, "Key Light Air
// MK.2 and newer"). Remembered so a light announcing every few seconds is logged once.

import type { AnsiLogger } from "matterbridge/logger";

import { deviceTypeName } from "../mapping.ts";
import type { DiscoveredService } from "./types.ts";

export const MK2_ISSUE_URL = "https://github.com/passtas/matterbridge-elgato/issues/1";

// A closed socket is not proof like the TXT key: a light booting can drop one request.
export const EMPTY_REPLY_RETRY_MS = 10 * 60 * 1000;

// MK.2 firmware publishes `tls=CERT_1_VER_EN`; no other generation has the key.
export const usesTlsTransport = (service: DiscoveredService): boolean =>
  service.txt.tls !== undefined;

export const advertisedModel = (txt: DiscoveredService["txt"]): string =>
  txt.md ?? deviceTypeName(txt.dt === undefined ? undefined : Number(txt.dt));

interface SkippedDevice {
  model: string;
  permanent: boolean;
  notedAt: number;
}

export class UnsupportedDevices {
  readonly #log: AnsiLogger;
  readonly #now: () => number;
  readonly #byHost = new Map<string, SkippedDevice>();
  readonly #explained = new Set<string>();

  constructor(log: AnsiLogger, now: () => number = Date.now) {
    this.#log = log;
    this.#now = now;
  }

  get count(): number {
    this.#dropExpired();
    return this.#byHost.size;
  }

  has(host: string): boolean {
    this.#dropExpired();
    return this.#byHost.has(host);
  }

  note(host: string, model: string, options: { permanent: boolean }): void {
    this.#byHost.set(host, { model, permanent: options.permanent, notedAt: this.#now() });
    const message =
      `${model} at ${host} uses the TLS protocol, which this plugin does not support yet. ` +
      `Follow ${MK2_ISSUE_URL} for progress.`;
    if (this.#explained.has(host)) {
      this.#log.debug(message);
      return;
    }
    this.#explained.add(host);
    this.#log.info(message);
  }

  #dropExpired(): void {
    for (const [host, skipped] of this.#byHost) {
      if (skipped.permanent || this.#now() - skipped.notedAt < EMPTY_REPLY_RETRY_MS) continue;
      this.#byHost.delete(host);
      this.#log.debug(`Trying ${skipped.model} at ${host} again after ${EMPTY_REPLY_RETRY_MS} ms`);
    }
  }
}
