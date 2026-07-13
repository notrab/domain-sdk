import { getDomain } from "tldts";

import { DomainSdkError } from "../../core/errors";
import { httpError, readJson, requireString, type Fetch } from "../../core/http";
import type {
  DomainProvider,
  ProviderContext,
  ProviderDomainInput,
  ProviderListInput,
} from "../../core/provider";
import { deduplicateRecords } from "../../core/records";
import type { DnsRecord, Domain, DomainPage } from "../../core/types";

/** bunny.net's default anycast nameservers, used unless a zone enables a custom pair. */
const BUNNY_NAMESERVERS = ["kiki.bunny.net", "coco.bunny.net"] as const;

/** bunny.net record-type integers (a subset of the full scriptable-DNS taxonomy). */
const RECORD_TYPE = {
  A: 0,
  AAAA: 1,
  CNAME: 2,
  PULLZONE: 7,
  SCRIPT: 11,
  NS: 12,
} as const;

/**
 * How a customer hostname should route to your platform once its zone is
 * delegated to bunny. `cname`/`a`/`aaaa` are standard records; `pullZone` and
 * `script` are bunny's scriptable record types (PZ and SCR).
 */
export type BunnyDnsTarget =
  | { type: "cname"; value: string }
  | { type: "a"; value: string | string[] }
  | { type: "aaaa"; value: string | string[] }
  | { type: "pullZone"; pullZoneId: number }
  | { type: "script"; scriptId: number };

export interface BunnyDnsOptions {
  accessKey: string;
  /** The record this adapter provisions inside each customer's bunny-hosted zone. */
  target: BunnyDnsTarget;
  /** TTL (seconds) for the provisioned routing record. Defaults to 300. */
  ttl?: number;
  /**
   * Ask bunny to automatically issue and renew a TLS certificate for the
   * routing record once the zone is delegated. Defaults to true.
   */
  autoSsl?: boolean;
  /** Override the API base URL (e.g. for a mock). Defaults to https://api.bunny.net. */
  apiUrl?: string;
  fetch?: Fetch;
}

export interface BunnyDnsProvider extends DomainProvider {
  readonly id: "bunny";
}

interface BunnyRecord {
  Id?: number;
  Type?: number;
  Name?: string | null;
  Value?: string | null;
  Ttl?: number;
  PullZoneId?: number | null;
  ScriptId?: number | null;
  AutoSslIssuance?: boolean;
  Disabled?: boolean;
}

interface BunnyZone {
  Id?: number;
  Domain?: string;
  Records?: BunnyRecord[];
  Nameserver1?: string | null;
  Nameserver2?: string | null;
  NameserversDetected?: boolean;
  CustomNameserversEnabled?: boolean;
  DateCreated?: string;
  DateModified?: string;
}

interface BunnyZoneList {
  Items?: BunnyZone[];
  CurrentPage?: number;
  TotalItems?: number;
  HasMoreItems?: boolean;
}

interface AddBunnyRecord {
  Type: number;
  Name: string;
  Value?: string;
  Ttl?: number;
  PullZoneId?: number;
  ScriptId?: number;
  AutoSslIssuance?: boolean;
}

export function bunnyDns(options: BunnyDnsOptions): BunnyDnsProvider {
  const accessKey = requireString(options.accessKey, "accessKey", "bunny");
  const target = normalizeTarget(options.target);
  const ttl = options.ttl ?? 300;
  const autoSsl = options.autoSsl ?? true;
  const apiUrl = (options.apiUrl ?? "https://api.bunny.net").replace(/\/$/, "");
  const doFetch = options.fetch ?? globalThis.fetch;
  if (!doFetch)
    throw new DomainSdkError("INVALID_CONFIGURATION", "bunny requires a fetch implementation.", {
      provider: "bunny",
    });

  const request = async <T>(
    path: string,
    context: ProviderContext,
    init?: RequestInit,
    notFoundOkay = false,
  ): Promise<T | undefined> => {
    let response: Response;
    try {
      response = await doFetch(`${apiUrl}${path}`, {
        ...init,
        signal: context.signal,
        headers: {
          accept: "application/json",
          AccessKey: accessKey,
          "content-type": "application/json",
          ...init?.headers,
        },
      });
    } catch (error) {
      if (context.signal?.aborted)
        throw new DomainSdkError("ABORTED", "The bunny request was cancelled.", {
          provider: "bunny",
          cause: error,
        });
      throw new DomainSdkError("PROVIDER_UNAVAILABLE", "Could not reach bunny.net.", {
        provider: "bunny",
        retryable: true,
        cause: error,
      });
    }

    const body = await readJson(response);
    if (!response.ok) {
      if (notFoundOkay && response.status === 404) return undefined;
      // bunny errors use PascalCase (Message/ErrorKey); reshape so httpError can read them.
      const object = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const normalized =
        typeof object.Message === "string"
          ? { error: { message: object.Message, code: object.ErrorKey } }
          : body;
      throw httpError("bunny", response, normalized, "bunny.net rejected the request.");
    }
    return body as T;
  };

  /** Split a hostname into its registrable zone domain and the in-zone record name. */
  const split = (hostname: string): { zoneDomain: string; recordName: string } => {
    const bare = hostname.startsWith("*.") ? hostname.slice(2) : hostname;
    const zoneDomain = getDomain(bare, { allowPrivateDomains: true });
    if (!zoneDomain)
      throw new DomainSdkError(
        "INVALID_HOSTNAME",
        `${hostname} has no registrable domain to host on bunny.net DNS.`,
        { provider: "bunny" },
      );
    const wildcard = hostname.startsWith("*.");
    const sub = bare === zoneDomain ? "" : bare.slice(0, -(zoneDomain.length + 1));
    const recordName = wildcard ? (sub ? `*.${sub}` : "*") : sub;
    return { zoneDomain, recordName };
  };

  const findZone = async (
    zoneDomain: string,
    context: ProviderContext,
  ): Promise<BunnyZone | undefined> => {
    const list = await request<BunnyZoneList>(
      `/dnszone?search=${encodeURIComponent(zoneDomain)}&perPage=1000`,
      context,
    );
    return (list?.Items ?? []).find((zone) => (zone.Domain ?? "").toLowerCase() === zoneDomain);
  };

  const fetchZone = async (id: number, context: ProviderContext): Promise<BunnyZone> => {
    const zone = await request<BunnyZone>(`/dnszone/${id}`, context);
    if (!zone?.Id)
      throw new DomainSdkError("REQUEST_FAILED", "bunny returned an invalid DNS-zone response.", {
        provider: "bunny",
      });
    return zone;
  };

  const ensureZone = async (zoneDomain: string, context: ProviderContext): Promise<BunnyZone> => {
    const existing = await findZone(zoneDomain, context);
    if (existing?.Id) return fetchZone(existing.Id, context);
    try {
      await request("/dnszone", context, {
        method: "POST",
        body: JSON.stringify({ Domain: zoneDomain }),
      });
    } catch (error) {
      // bunny returns 400/409 when the zone already exists on the account; adopt it.
      if (
        !(error instanceof DomainSdkError) ||
        (error.statusCode !== 400 && error.statusCode !== 409)
      )
        throw error;
    }
    const created = await findZone(zoneDomain, context);
    if (!created?.Id)
      throw new DomainSdkError("REQUEST_FAILED", `bunny did not create a zone for ${zoneDomain}.`, {
        provider: "bunny",
      });
    return fetchZone(created.Id, context);
  };

  /** The routing records this adapter would create for a hostname, given its record name. */
  const desiredRecords = (recordName: string): AddBunnyRecord[] => {
    const base = { Name: recordName, Ttl: ttl };
    switch (target.type) {
      case "cname":
        return [{ ...base, Type: RECORD_TYPE.CNAME, Value: target.value, AutoSslIssuance: autoSsl }];
      case "a":
        return target.value.map((value) => ({ ...base, Type: RECORD_TYPE.A, Value: value }));
      case "aaaa":
        return target.value.map((value) => ({ ...base, Type: RECORD_TYPE.AAAA, Value: value }));
      case "pullZone":
        return [
          {
            ...base,
            Type: RECORD_TYPE.PULLZONE,
            PullZoneId: target.pullZoneId,
            AutoSslIssuance: autoSsl,
          },
        ];
      case "script":
        return [{ ...base, Type: RECORD_TYPE.SCRIPT, ScriptId: target.scriptId }];
    }
  };

  /** The record type this adapter owns for a given hostname (used to match/idempotently manage). */
  const managedTypes = new Set(desiredRecords("").map((record) => record.Type));

  const matchesName = (record: BunnyRecord, recordName: string) =>
    (record.Name ?? "").toLowerCase() === recordName.toLowerCase();

  const managedRecords = (zone: BunnyZone, recordName: string): BunnyRecord[] =>
    (zone.Records ?? []).filter(
      (record) => managedTypes.has(record.Type ?? -1) && matchesName(record, recordName),
    );

  const expectedNameservers = (zone: BunnyZone): string[] => {
    if (zone.CustomNameserversEnabled && (zone.Nameserver1 || zone.Nameserver2))
      return [zone.Nameserver1, zone.Nameserver2].filter(
        (ns): ns is string => typeof ns === "string" && ns.length > 0,
      );
    return [...BUNNY_NAMESERVERS];
  };

  const normalize = (zone: BunnyZone, hostname: string, recordName: string): Domain => {
    if (!zone.Domain || zone.Id == null)
      throw new DomainSdkError("REQUEST_FAILED", "bunny returned an invalid DNS-zone response.", {
        provider: "bunny",
      });
    // bunny detects delegation server-side; a fresh zone can report it optimistically,
    // so treat it as the readiness signal but flag the caveat in verification.message.
    const delegated = zone.NameserversDetected === true;
    const recordStatus: DnsRecord["status"] = delegated ? "valid" : "pending";
    const nameservers = expectedNameservers(zone);
    const delegation: DnsRecord[] = nameservers.map((ns) => ({
      type: "NS",
      name: zone.Domain!,
      value: ns,
      purpose: "routing",
      required: true,
      status: recordStatus,
      description: `Delegate ${zone.Domain} to bunny.net by setting this nameserver at your registrar.`,
    }));
    const records = deduplicateRecords(delegation);
    const routing = managedRecords(zone, recordName);
    const sslManaged = routing.some((record) => record.AutoSslIssuance) || target.type === "script";

    return {
      id: `${zone.Id}:${hostname}`,
      hostname,
      provider: "bunny",
      status: delegated ? "active" : "pending_dns",
      records,
      verification: {
        status: delegated ? "verified" : "pending",
        records: delegation,
        message: delegated
          ? "bunny.net detects delegation server-side. A freshly created zone can report delegation before nameservers fully propagate; confirm with an external NS lookup against your registrar for authoritative readiness."
          : `Point the nameservers for ${zone.Domain} at bunny.net (${nameservers.join(", ")}) to activate this hostname.`,
      },
      certificate: {
        status: delegated && sslManaged ? "unknown" : "pending",
        message:
          delegated && sslManaged
            ? "bunny.net automatically issues and renews the TLS certificate for this record; certificate details are not exposed by this API."
            : undefined,
      },
      issues: [],
      createdAt: zone.DateCreated ? new Date(zone.DateCreated) : undefined,
      updatedAt: zone.DateModified ? new Date(zone.DateModified) : undefined,
    };
  };

  const get = async ({ hostname }: ProviderDomainInput, context: ProviderContext) => {
    const { zoneDomain, recordName } = split(hostname);
    const summary = await findZone(zoneDomain, context);
    if (!summary?.Id)
      throw new DomainSdkError("DOMAIN_NOT_FOUND", `${zoneDomain} is not a DNS zone on bunny.net.`, {
        provider: "bunny",
      });
    const zone = await fetchZone(summary.Id, context);
    if (managedRecords(zone, recordName).length === 0)
      throw new DomainSdkError(
        "DOMAIN_NOT_FOUND",
        `${hostname} is not routed in the bunny.net DNS zone for ${zoneDomain}.`,
        { provider: "bunny" },
      );
    return normalize(zone, hostname, recordName);
  };

  const hostnameFor = (zone: BunnyZone, record: BunnyRecord): string => {
    const name = record.Name ?? "";
    return name ? `${name}.${zone.Domain}` : (zone.Domain ?? "");
  };

  return {
    id: "bunny",
    capabilities: {
      list: true,
      explicitVerification: false,
      managedCertificates: true,
      apexDomains: true,
      wildcardDomains: true,
    },
    async add({ hostname }, context) {
      const { zoneDomain, recordName } = split(hostname);
      let zone = await ensureZone(zoneDomain, context);
      if (managedRecords(zone, recordName).length === 0) {
        for (const record of desiredRecords(recordName))
          await request(`/dnszone/${zone.Id}/records`, context, {
            method: "PUT",
            body: JSON.stringify(record),
          });
        zone = await fetchZone(zone.Id as number, context);
      }
      return normalize(zone, hostname, recordName);
    },
    get,
    async list(input: ProviderListInput, context: ProviderContext): Promise<DomainPage> {
      const page = input.cursor ? Number.parseInt(input.cursor, 10) : 1;
      if (!Number.isInteger(page) || page < 1)
        throw new DomainSdkError("REQUEST_FAILED", "Invalid bunny list cursor.", {
          provider: "bunny",
        });
      const list = await request<BunnyZoneList>(
        `/dnszone?page=${page}&perPage=${input.limit}`,
        context,
      );
      const domains: Domain[] = [];
      for (const summary of list?.Items ?? []) {
        if (summary.Id == null || !summary.Domain) continue;
        const zone = summary.Records ? summary : await fetchZone(summary.Id, context);
        for (const record of zone.Records ?? []) {
          if (!managedTypes.has(record.Type ?? -1)) continue;
          const recordName = record.Name ?? "";
          domains.push(normalize(zone, hostnameFor(zone, record), recordName));
        }
      }
      return { domains, nextCursor: list?.HasMoreItems ? String(page + 1) : undefined };
    },
    async remove({ hostname }, context) {
      const { zoneDomain, recordName } = split(hostname);
      const summary = await findZone(zoneDomain, context);
      if (!summary?.Id) return;
      const zone = await fetchZone(summary.Id, context);
      for (const record of managedRecords(zone, recordName)) {
        if (record.Id == null) continue;
        await request(
          `/dnszone/${zone.Id}/records/${record.Id}`,
          context,
          { method: "DELETE" },
          true,
        );
      }
    },
  };
}

type NormalizedTarget =
  | { type: "cname"; value: string }
  | { type: "a"; value: string[] }
  | { type: "aaaa"; value: string[] }
  | { type: "pullZone"; pullZoneId: number }
  | { type: "script"; scriptId: number };

function normalizeTarget(target: BunnyDnsTarget): NormalizedTarget {
  const fail = (message: string): never => {
    throw new DomainSdkError("INVALID_CONFIGURATION", message, { provider: "bunny" });
  };
  if (!target || typeof target !== "object") fail("bunny requires a target.");
  switch (target.type) {
    case "cname":
      return { type: "cname", value: requireString(target.value, "target.value", "bunny").trim() };
    case "a":
    case "aaaa": {
      const values = (Array.isArray(target.value) ? target.value : [target.value])
        .map((value) => (typeof value === "string" ? value.trim() : ""))
        .filter(Boolean);
      if (values.length === 0) fail(`bunny requires at least one ${target.type.toUpperCase()} address.`);
      return { type: target.type, value: values };
    }
    case "pullZone":
      if (!Number.isInteger(target.pullZoneId))
        fail("bunny pullZone target requires a numeric pullZoneId.");
      return { type: "pullZone", pullZoneId: target.pullZoneId };
    case "script":
      if (!Number.isInteger(target.scriptId))
        fail("bunny script target requires a numeric scriptId.");
      return { type: "script", scriptId: target.scriptId };
    default:
      return fail(`bunny does not support the "${(target as { type?: string }).type}" target type.`);
  }
}
