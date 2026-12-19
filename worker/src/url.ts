/** Public HTTPS URL checks for user-supplied endpoints and pages. */

function isBlockedIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) ||
    (a === 198 && b >= 18 && b <= 19) ||
    (a === 198 && b === 51 && parts[2] === 100) ||
    (a === 203 && b === 0 && parts[2] === 113) ||
    a >= 224
  );
}

function isBlockedIpLiteral(host: string): boolean {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isBlockedIpv4(host);
  const bare = host.replace(/^\[|\]$/g, "");
  if (!bare.includes(":")) return false;
  if (bare === "::" || bare === "::1") return true;
  if (bare.startsWith("::ffff:") || bare.startsWith("0:")) return true;
  const first = parseInt(bare.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

function isPrivateHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (!name) return true;
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local") || name.endsWith(".internal")) return true;
  if (isBlockedIpLiteral(name)) return true;
  // Single-label hosts resolve on internal networks, not the public internet.
  if (!name.includes(".") && !name.includes(":")) return true;
  return false;
}

/** Null when the URL is a public HTTPS URL, otherwise a short reason safe to show the user. */
export function publicUrlError(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "URL is not valid.";
  }
  if (url.protocol !== "https:") return "URL must start with https://";
  if (url.username || url.password) return "URL must not contain credentials.";
  if (isPrivateHost(url.hostname)) return "URL must point to a public host.";
  return null;
}
