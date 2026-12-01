// Security events and audit records as structured log lines.
//
// Each line is one JSON object, so a Vercel log drain (Settings, Drains in
// the Vercel team) hands them to Datadog, Splunk, Elastic, Axiom, Better
// Stack or any other SIEM as fields rather than text. Every line has
// "source": "signudoc" and a "type":
//
// - "security": something worth an operator's attention (a refused request,
//   a failure), from logSecurityEvent.
// - "audit": a copy of a row just committed to one of the two audit trails,
//   from logAuditRecord. "trail" is "site" (system_audit_events) or
//   "envelope" (audit_events). The database rows stay the record; "sequence"
//   and "rowHash" match a line to its row and show a gap in what arrived.
//
// AUDIT_LOG=off stops the audit lines. Security lines are always written.
//
// PetskySign: the host keeps these logs (Coolify), outside the rules the
// audit trail follows, so no line carries personal data. An audit line has
// the row's ids, event and hash, without the email address, IP address,
// user agent or the metadata other than ids (names, CPF, location); the row
// in the database has them. A security line has the IP address with its
// last part zeroed (maskIpAddress).

type SecurityLogLevel = "error" | "info" | "warn";

type SecurityLogInput = {
  category: string;
  ipAddress?: string | null;
  message: string;
  metadata?: Record<string, unknown>;
  path?: string;
  userId?: string | null;
};

const TOKEN_PATH_PATTERNS = [
  /^\/sign\/[^/]+/i,
  /^\/api\/signing\/[^/]+/i,
  /^\/api\/download\/[^/]+/i,
  /^\/download\/[^/]+/i,
] as const;

function normalizeLoggedPath(path: string): string {
  if (path.startsWith("/")) {
    return path;
  }

  try {
    return new URL(path).pathname;
  } catch {
    return path;
  }
}

function getConsoleMethod(level: SecurityLogLevel) {
  if (level === "info") {
    return console.info;
  }

  if (level === "warn") {
    return console.warn;
  }

  return console.error;
}

export function redactSensitivePath(path: string): string {
  const normalizedPath = normalizeLoggedPath(path);

  for (const pattern of TOKEN_PATH_PATTERNS) {
    if (pattern.test(normalizedPath)) {
      return normalizedPath.replace(pattern, (match) => {
        const segments = match.split("/");

        if (segments.length < 3) {
          return match;
        }

        segments[segments.length - 1] = "[redacted]";

        return segments.join("/");
      });
    }
  }

  return normalizedPath;
}

/**
 * PetskySign: an IP address with its last part zeroed (IPv4 to /24, IPv6 to
 * /48): enough to tell one network's requests apart in the logs, not to
 * point at one person. Null for anything that is not an address.
 */
export function maskIpAddress(
  address: string | null | undefined,
): string | null {
  const value = address?.trim() ?? "";
  const ipv4 = /^(?:::ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/i.exec(
    value,
  );

  if (ipv4) {
    return `${ipv4[1]}.0`;
  }

  if (/^[0-9a-f:]+$/i.test(value) && value.includes(":")) {
    const [head = ""] = value.split("::");
    const groups = head.split(":").filter(Boolean).slice(0, 3);

    return `${groups.join(":")}::`;
  }

  return null;
}

/** PetskySign: only the ids from an audit row's metadata (signerId...). */
function metadataIds(metadata: unknown): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }

  const ids = Object.entries(metadata).filter(([key]) => /Ids?$/.test(key));

  return ids.length > 0 ? Object.fromEntries(ids) : null;
}

export function logSecurityEvent(
  level: SecurityLogLevel,
  input: SecurityLogInput,
): void {
  const consoleMethod = getConsoleMethod(level);

  consoleMethod(
    toLogLine({
      category: input.category,
      ipAddress: maskIpAddress(input.ipAddress),
      level,
      message: input.message,
      metadata: input.metadata ?? null,
      path: input.path ? redactSensitivePath(input.path) : null,
      type: "security",
      userId: input.userId ?? null,
    }),
  );
}

export type AuditLogRecord = {
  actorEmail: string | null;
  /** "user" for the site trail; the envelope trail's actor type otherwise. */
  actorType?: string | null;
  actorUserId?: string | null;
  /** Seconds since the epoch, as stored. */
  createdAt: number;
  envelopeId?: string | null;
  event: string;
  id: string;
  ipAddress: string | null;
  metadata: unknown;
  rowHash: string | null;
  sequence: number | null;
  targetUserId?: string | null;
  trail: "envelope" | "site";
  userAgent: string | null;
};

export function isAuditLogEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.AUDIT_LOG?.trim().toLowerCase() !== "off";
}

/** Writes one committed audit row as a log line. Never throws. */
export function logAuditRecord(record: AuditLogRecord): void {
  if (!isAuditLogEnabled()) {
    return;
  }

  try {
    console.info(
      toLogLine({
        actorType: record.actorType ?? null,
        actorUserId: record.actorUserId ?? null,
        envelopeId: record.envelopeId ?? null,
        event: record.event,
        id: record.id,
        level: "info",
        metadata: metadataIds(record.metadata),
        occurredAt: new Date(record.createdAt * 1000).toISOString(),
        rowHash: record.rowHash,
        sequence: record.sequence,
        targetUserId: record.targetUserId ?? null,
        trail: record.trail,
        type: "audit",
      }),
    );
  } catch {
    // A log line is a copy. Failing to write one must not fail the change.
  }
}

/** One JSON object on one line, with the fields every line shares. */
export function toLogLine(
  fields: Record<string, unknown> & { level: string; type: string },
): string {
  return JSON.stringify({
    source: "signudoc",
    time: new Date().toISOString(),
    ...fields,
  });
}

export function logRouteError(
  error: unknown,
  input: Omit<SecurityLogInput, "message"> & {
    message: string;
  },
): void {
  logSecurityEvent("error", input);
  console.error(error);
}
