// All CLI output goes through here: `src/` bans `console`.

export type Writer = {
  out: (line: string) => void;
  err: (line: string) => void;
};

export const processWriter: Writer = {
  out: (line) => {
    process.stdout.write(`${line}\n`);
  },
  err: (line) => {
    process.stderr.write(`${line}\n`);
  },
};

export function bufferWriter(): Writer & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    out: (line) => {
      lines.push(line);
    },
    err: (line) => {
      errors.push(line);
    },
  };
}
