/** The keys are never logged: every error string passes through redact(). */
const SECRET_VALUES: string[] = [];

export function rememberSecret(value: string | undefined): void {
  if (value && value.length >= 8 && !SECRET_VALUES.includes(value)) SECRET_VALUES.push(value);
}

export function redact(text: string): string {
  let out = text;
  for (const value of SECRET_VALUES) out = out.split(value).join("<redacted>");
  return out.replace(/bot\d+:[A-Za-z0-9_-]{10,}/g, "<token>");
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return redact(`${error.name}: ${error.message}`);
  return redact(String(error));
}
