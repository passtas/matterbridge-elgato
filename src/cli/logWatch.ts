// Patterns checked against Matterbridge 3.10.8's log lines; test/cli.test.ts holds samples.

// oxlint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001B\[[0-9;]*[A-Za-z]/g;

const MANUAL_CODE_PATTERN = /manual pairing code:?\s*(\d{11,})/gi;
const QR_URL_PATTERN = /QR ?code URL:\s*(\S+)/gi;
const COMMISSIONED_PATTERN = /already commissioned/i;

export type PairingInfo = {
  manualPairingCode: string | undefined;
  qrUrl: string | undefined;
  commissioned: boolean;
};

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function lastMatch(pattern: RegExp, text: string): string | undefined {
  pattern.lastIndex = 0;
  let found: string | undefined;
  let match = pattern.exec(text);
  while (match) {
    if (match[1]) found = match[1];
    match = pattern.exec(text);
  }
  return found;
}

export function scanLogs(text: string): PairingInfo {
  const clean = stripAnsi(text);
  return {
    manualPairingCode: lastMatch(MANUAL_CODE_PATTERN, clean),
    qrUrl: lastMatch(QR_URL_PATTERN, clean),
    commissioned: COMMISSIONED_PATTERN.test(clean),
  };
}

export function isPairingComplete(info: PairingInfo): boolean {
  return info.commissioned || (info.manualPairingCode !== undefined && info.qrUrl !== undefined);
}

export type WaitOptions = {
  readLogs: () => string | Promise<string>;
  timeoutMs: number;
  pollMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onPoll?: (attempt: number) => void;
};

export type WaitResult = { info: PairingInfo; timedOut: boolean; attempts: number };

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function waitForPairing(options: WaitOptions): Promise<WaitResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + options.timeoutMs;

  let attempts = 0;
  let info: PairingInfo = { manualPairingCode: undefined, qrUrl: undefined, commissioned: false };

  for (;;) {
    attempts += 1;
    options.onPoll?.(attempts);
    info = scanLogs(await options.readLogs());
    if (isPairingComplete(info)) return { info, timedOut: false, attempts };
    if (now() >= deadline) return { info, timedOut: true, attempts };
    await sleep(options.pollMs);
  }
}
