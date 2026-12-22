import type {
  AccessoryInfo,
  BatteryInfo,
  ElgatoErrorBody,
  LightPatch,
  LightsResponse,
  LightsSettings,
} from "./types.ts";

export const ELGATO_PORT = 9123;
export const DEFAULT_TIMEOUT_MS = 5000;

export interface ElgatoHttpErrorOptions {
  body?: string;
  emptyReply?: boolean;
  refused?: boolean;
}

export class ElgatoHttpError extends Error {
  // 0 when no response arrived.
  readonly status: number;
  readonly body: string | undefined;
  // Connected, then closed without a reply: how an MK.2 looks (elgato/unsupported.ts).
  readonly emptyReply: boolean;
  // The device said no. False for no answer or an unparsable 200: either may have been applied.
  readonly refused: boolean;

  constructor(message: string, status: number, options: ElgatoHttpErrorOptions = {}) {
    super(message);
    this.name = "ElgatoHttpError";
    this.status = status;
    this.body = options.body;
    this.emptyReply = options.emptyReply === true;
    this.refused = options.refused === true;
  }
}

// Undici's "closed before any response"; an offline light times out or refuses instead.
const EMPTY_REPLY_CODE = "UND_ERR_SOCKET";

const isEmptyReply = (error: unknown): boolean =>
  (error as { cause?: { code?: unknown } }).cause?.code === EMPTY_REPLY_CODE;

const hasErrorBody = (body: unknown): body is ElgatoErrorBody =>
  typeof body === "object" && body !== null && Array.isArray((body as ElgatoErrorBody).errors);

export const parseHost = (value: string): { host: string; port: number | undefined } => {
  const bracketed = /^\[(?<host>.+)\](?::(?<port>\d+))?$/u.exec(value);
  if (bracketed?.groups) {
    const { host, port } = bracketed.groups;
    return { host: host as string, port: port === undefined ? undefined : Number(port) };
  }
  const parts = value.split(":");
  if (parts.length === 2 && /^\d+$/u.test(parts[1] as string)) {
    return { host: parts[0] as string, port: Number(parts[1]) };
  }
  return { host: value, port: undefined };
};

// Port only when not 9123, so a real light keeps one bare host string as its key everywhere.
export const formatHost = (host: string, port: number | undefined): string => {
  if (port === undefined || port === 0 || port === ELGATO_PORT) return host;
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
};

export interface ElgatoClientOptions {
  port?: number;
  timeoutMs?: number;
}

export class ElgatoClient {
  #host: string;
  readonly port: number;
  readonly timeoutMs: number;
  #hasBattery: boolean | undefined;

  constructor(host: string, options: ElgatoClientOptions = {}) {
    this.#host = host;
    this.port = options.port ?? ELGATO_PORT;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get host(): string {
    return this.#host;
  }

  set host(host: string) {
    this.#host = host;
  }

  get baseUrl(): string {
    const authority =
      this.#host.includes(":") && !this.#host.startsWith("[") ? `[${this.#host}]` : this.#host;
    return `http://${authority}:${this.port}`;
  }

  async #request<T>(method: "GET" | "PUT", path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    let response: Response;
    try {
      // Never send an `Origin` header: newer firmware answers 403 (docs/elgato-protocol.md §2).
      response = await fetch(url, {
        method,
        signal: AbortSignal.timeout(this.timeoutMs),
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new ElgatoHttpError(`${method} ${url} failed: ${(error as Error).message}`, 0, {
        emptyReply: isEmptyReply(error),
      });
    }

    const text = await response.text();
    if (!response.ok) {
      throw new ElgatoHttpError(`${method} ${url} returned ${response.status}`, response.status, {
        body: text,
        refused: response.status >= 400,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new ElgatoHttpError(`${method} ${url} returned a non-JSON body`, response.status, {
        body: text,
      });
    }

    // The Strip can answer an error object with HTTP 200 (docs/elgato-protocol.md §3).
    if (hasErrorBody(parsed)) {
      const message = parsed.errors.map((entry) => entry.message).join("; ");
      throw new ElgatoHttpError(
        `${method} ${url} returned an error body: ${message}`,
        response.status,
        { body: text, refused: true },
      );
    }

    return parsed as T;
  }

  getAccessoryInfo(): Promise<AccessoryInfo> {
    return this.#request<AccessoryInfo>("GET", "/elgato/accessory-info");
  }

  getLights(): Promise<LightsResponse> {
    return this.#request<LightsResponse>("GET", "/elgato/lights");
  }

  getLightsSettings(): Promise<LightsSettings> {
    return this.#request<LightsSettings>("GET", "/elgato/lights/settings");
  }

  getBatteryInfo(): Promise<BatteryInfo> {
    return this.#request<BatteryInfo>("GET", "/elgato/battery-info");
  }

  get hasBattery(): boolean | undefined {
    return this.#hasBattery;
  }

  // Probed, never by `dt` or `features` (docs/elgato-protocol.md §3). A 404 or an `errors` 200 is
  // a final no; a 5xx or no answer throws, since a struggling light may still have one.
  async probeBattery(): Promise<BatteryInfo | undefined> {
    if (this.#hasBattery === false) return undefined;
    try {
      const info = await this.getBatteryInfo();
      this.#hasBattery = true;
      return info;
    } catch (error) {
      if (
        error instanceof ElgatoHttpError &&
        error.refused &&
        (error.status === 404 || error.status < 400)
      ) {
        this.#hasBattery = false;
        return undefined;
      }
      throw error;
    }
  }

  putLights(patch: LightPatch): Promise<LightsResponse> {
    return this.#request<LightsResponse>("PUT", "/elgato/lights", {
      numberOfLights: 1,
      lights: [patch],
    });
  }
}
