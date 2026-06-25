export function positionalArgs(): string[] {
  return process.argv.slice(2).filter((arg) => arg !== "--");
}

export function requiredArg(args: string[], index: number, name: string): string {
  const value = args[index];
  if (!value) {
    throw new Error(`Missing required argument: ${name}`);
  }
  return value;
}

export function optionalNumber(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected a number, got: ${value}`);
  }
  return parsed;
}

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export function runCli(fn: () => unknown): void {
  try {
    printJson(fn());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
