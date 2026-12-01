import { z } from "zod";

/**
 * PetskySign: where a signer was when they opened, accepted and signed, as
 * evidence beside the IP address and the browser (D4Sign shows the same).
 *
 * Two sources, kept apart and always labelled:
 *
 * - "ip": approximate, from the visitor's IP address. Cloudflare looks it up
 *   and sends it in the cf-ipcity, cf-region, cf-ipcountry, cf-iplatitude
 *   and cf-iplongitude headers once the zone's "Add visitor location
 *   headers" managed transform is on. Read only when
 *   TRUSTED_LOCATION_HEADERS=cloudflare, because without Cloudflare in front
 *   anyone could send those headers.
 * - "device": from the phone or computer, only if the signer allowed the
 *   browser to share it. Never required: signing works without it.
 */

export type IpLocation = {
  city: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
  region: string | null;
  source: "ip";
};

/**
 * Decimals kept of the device's coordinates: 3 is about 110 m, enough to
 * place the signature in a neighbourhood. The browser's fix can be good to
 * the metre, which says more about the signer than the evidence needs
 * (LGPD, art. 6, III): it is rounded here, as the signature is read, before
 * it enters the evidence and its hash.
 */
const DEVICE_COORDINATE_DECIMALS = 3;
/** About the size of that rounding: the stored point is no finer. */
const DEVICE_ROUNDED_ACCURACY_METERS = 110;

function roundCoordinate(value: number): number {
  const factor = 10 ** DEVICE_COORDINATE_DECIMALS;

  return Math.round(value * factor) / factor;
}

export const deviceLocationSchema = z
  .object({
    accuracy: z.number().finite().min(0).max(100_000),
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
  })
  .transform(({ accuracy, latitude, longitude }) => ({
    // The certificate prints it beside the point: never finer than the point.
    accuracy: Math.max(accuracy, DEVICE_ROUNDED_ACCURACY_METERS),
    latitude: roundCoordinate(latitude),
    longitude: roundCoordinate(longitude),
  }));

export type DeviceLocation = z.infer<typeof deviceLocationSchema> & {
  source: "device";
};

/** What the signer's browser answered when asked for the location. */
export const deviceLocationStatusSchema = z.enum([
  "shared",
  "denied",
  "unavailable",
]);

export type DeviceLocationStatus = z.infer<typeof deviceLocationStatusSchema>;

type LocationEnv = Record<string, string | undefined>;

/**
 * Cloudflare sends names such as "Maceió" as raw UTF-8 bytes, and header
 * values are read one byte per character, so they arrive as "MaceiÃ³".
 * Reads them back as UTF-8 when that is what they are; text that is not
 * valid UTF-8 (a real Latin-1 name) is left as it came.
 */
function fromUtf8Bytes(value: string): string {
  if (!/[\u0080-\u00ff]/.test(value) || /[^\u0000-\u00ff]/.test(value)) {
    return value;
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.from(value, "latin1"),
    );
  } catch {
    return value;
  }
}

function headerText(headers: Headers, name: string): string | null {
  const raw = headers.get(name)?.trim();

  if (!raw) {
    return null;
  }

  let value = raw;

  try {
    // Some proxies percent-encode non-ASCII names ("S%C3%A3o Paulo").
    value = decodeURIComponent(raw);
  } catch {
    value = raw;
  }

  value = fromUtf8Bytes(value);

  // Free text that ends up in the audit trail and the certificate.
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 80);

  return clean || null;
}

function headerNumber(
  headers: Headers,
  name: string,
  limit: number,
): number | null {
  const value = Number(headers.get(name));

  return headers.get(name) !== null &&
    Number.isFinite(value) &&
    Math.abs(value) <= limit
    ? value
    : null;
}

export function getIpLocation(
  headers: Headers,
  env: LocationEnv = process.env,
): IpLocation | null {
  if (env.TRUSTED_LOCATION_HEADERS?.trim().toLowerCase() !== "cloudflare") {
    return null;
  }

  const location: IpLocation = {
    city: headerText(headers, "cf-ipcity"),
    country: headerText(headers, "cf-ipcountry"),
    latitude: headerNumber(headers, "cf-iplatitude", 90),
    longitude: headerNumber(headers, "cf-iplongitude", 180),
    region: headerText(headers, "cf-region"),
    source: "ip",
  };

  // "XX" and "T1" are Cloudflare's "unknown" and "Tor" countries.
  if (location.country === "XX" || location.country === "T1") {
    location.country = null;
  }

  return location.city || location.region || location.country ? location : null;
}

/** The location part of an audit event's metadata. */
export function locationMetadata(input: {
  device?: DeviceLocation | null;
  deviceStatus?: DeviceLocationStatus | null;
  ip?: IpLocation | null;
}): { location?: Record<string, unknown> } {
  const location: Record<string, unknown> = {};

  if (input.ip) {
    location.ip = input.ip;
  }

  if (input.device) {
    location.device = input.device;
  }

  if (input.deviceStatus) {
    location.deviceStatus = input.deviceStatus;
  }

  return Object.keys(location).length > 0 ? { location } : {};
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readText(value: unknown): string | null {
  // Rows recorded before fromUtf8Bytes existed show right too.
  return typeof value === "string" && value.trim()
    ? fromUtf8Bytes(value.trim())
    : null;
}

function coordinates(
  latitude: number,
  longitude: number,
  decimals = 5,
): string {
  return `${latitude.toFixed(decimals)}, ${longitude.toFixed(decimals)}`;
}

/**
 * Lines for the certificate, in the app's language through `translate`.
 * Each says where the location came from, so an approximate one is never
 * shown as if it were exact.
 */
export function describeLocation(
  metadata: Record<string, unknown> | null | undefined,
  translate: (text: string, params?: Record<string, string>) => string,
): string[] {
  const location = metadata?.location;

  if (!location || typeof location !== "object") {
    return [];
  }

  const { device, deviceStatus, ip } = location as Record<string, unknown>;
  const lines: string[] = [];

  if (device && typeof device === "object") {
    const record = device as Record<string, unknown>;
    const latitude = readNumber(record.latitude);
    const longitude = readNumber(record.longitude);
    const accuracy = readNumber(record.accuracy);

    if (latitude !== null && longitude !== null) {
      lines.push(
        translate(
          "Location shared by the device: {coordinates} (accuracy {meters} m)",
          {
            // Locations recorded before the rounding print no finer either.
            coordinates: coordinates(
              latitude,
              longitude,
              DEVICE_COORDINATE_DECIMALS,
            ),
            meters: String(Math.round(accuracy ?? 0)),
          },
        ),
      );
    }
  } else if (deviceStatus === "denied") {
    lines.push(translate("Device location: not allowed by the signer"));
  } else if (deviceStatus === "unavailable") {
    lines.push(translate("Device location: unavailable"));
  }

  if (ip && typeof ip === "object") {
    const record = ip as Record<string, unknown>;
    const place = [
      readText(record.city),
      readText(record.region),
      readText(record.country),
    ]
      .filter(Boolean)
      .join(", ");
    const latitude = readNumber(record.latitude);
    const longitude = readNumber(record.longitude);

    if (place) {
      lines.push(
        latitude !== null && longitude !== null
          ? translate("Approximate location by IP: {place} ({coordinates})", {
              coordinates: coordinates(latitude, longitude),
              place,
            })
          : translate("Approximate location by IP: {place}", { place }),
      );
    }
  }

  return lines;
}
