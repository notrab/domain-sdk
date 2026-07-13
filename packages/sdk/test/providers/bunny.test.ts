import { describe, expect, test } from "bun:test";
import { createDomainClient } from "../../src";
import { bunnyDns } from "../../src/providers/bunny";
import { json, mockFetch } from "../helpers/fetch";

const API = "https://api.bunny.net";

interface ZoneState {
  Id: number;
  Domain: string;
  Records: Array<Record<string, unknown>>;
  NameserversDetected: boolean;
}

/**
 * A tiny in-memory bunny.net DNS API: one account with zones keyed by domain,
 * supporting search/list, create-zone, get-zone, add-record (PUT), and
 * delete-record (DELETE).
 */
function setup(initial: ZoneState[] = []) {
  const zones = new Map<string, ZoneState>(initial.map((z) => [z.Domain, z]));
  let nextZoneId = 100 + zones.size;
  let nextRecordId = 1;

  return mockFetch((url, init) => {
    const method = init?.method ?? "GET";
    const path = url.pathname;
    const zoneById = (id: number) => [...zones.values()].find((z) => z.Id === id);

    // GET /dnszone (list + search)
    if (path === "/dnszone" && method === "GET") {
      const search = url.searchParams.get("search")?.toLowerCase();
      const items = [...zones.values()].filter((z) =>
        search ? z.Domain.toLowerCase() === search : true,
      );
      return json({ Items: items, CurrentPage: 1, TotalItems: items.length, HasMoreItems: false });
    }

    // POST /dnszone (create zone)
    if (path === "/dnszone" && method === "POST") {
      const domain = JSON.parse(String(init?.body ?? "{}")).Domain as string;
      if (zones.has(domain)) return json({ Message: "Zone already exists.", ErrorKey: "zone.taken" }, 400);
      const zone: ZoneState = { Id: nextZoneId++, Domain: domain, Records: [], NameserversDetected: false };
      zones.set(domain, zone);
      return json(zone, 201);
    }

    const zoneMatch = path.match(/^\/dnszone\/(\d+)$/);
    if (zoneMatch && method === "GET") {
      const zone = zoneById(Number(zoneMatch[1]));
      return zone ? json(zone) : json({ Message: "Not found", ErrorKey: "zone.missing" }, 404);
    }

    const recordsMatch = path.match(/^\/dnszone\/(\d+)\/records$/);
    if (recordsMatch && method === "PUT") {
      const zone = zoneById(Number(recordsMatch[1]));
      if (!zone) return json({ Message: "Not found" }, 404);
      const record = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const created = { Id: nextRecordId++, ...record };
      zone.Records.push(created);
      return json(created, 201);
    }

    const recordMatch = path.match(/^\/dnszone\/(\d+)\/records\/(\d+)$/);
    if (recordMatch && method === "DELETE") {
      const zone = zoneById(Number(recordMatch[1]));
      if (zone) zone.Records = zone.Records.filter((r) => r.Id !== Number(recordMatch[2]));
      return new Response(undefined, { status: 204 });
    }

    return json({ Message: `Unhandled ${method} ${path}` }, 500);
  });
}

describe("bunny DNS adapter", () => {
  test("provisions a zone, routing record, and delegation instructions", async () => {
    const mock = setup();
    const client = createDomainClient({
      provider: bunnyDns({
        accessKey: "key",
        target: { type: "cname", value: "cdn.b-cdn.net" },
        apiUrl: API,
        fetch: mock.fetch,
      }),
    });

    const added = await client.add("app.customer.com");
    expect(added.provider).toBe("bunny");
    expect(added.status).toBe("pending_dns");
    // Customer's required action is nameserver delegation, expressed as NS records at the apex.
    expect(added.records).toEqual([
      expect.objectContaining({ type: "NS", name: "customer.com", value: "kiki.bunny.net", required: true }),
      expect.objectContaining({ type: "NS", name: "customer.com", value: "coco.bunny.net", required: true }),
    ]);
    expect(added.verification.status).toBe("pending");

    // The CNAME routing record was created inside the bunny-hosted zone.
    const createRecord = mock.calls.find(
      (c) => c.init?.method === "PUT" && String(c.url).includes("/records"),
    );
    expect(JSON.parse(String(createRecord?.init?.body))).toMatchObject({
      Type: 2,
      Name: "app",
      Value: "cdn.b-cdn.net",
      AutoSslIssuance: true,
    });

    // add is idempotent: a second call reuses the existing record (no new PUT).
    const putsBefore = mock.calls.filter((c) => c.init?.method === "PUT").length;
    const again = await client.add("app.customer.com");
    expect(again.id).toBe(added.id);
    expect(mock.calls.filter((c) => c.init?.method === "PUT").length).toBe(putsBefore);

    expect((await client.get("app.customer.com")).hostname).toBe("app.customer.com");
    expect((await client.list()).domains).toHaveLength(1);

    await client.remove("app.customer.com");
    await client.remove("app.customer.com");
    await expect(client.get("app.customer.com")).rejects.toMatchObject({ code: "DOMAIN_NOT_FOUND" });

    expect(mock.calls.every((c) => c.init?.headers != null)).toBe(true);
  });

  test("reports active once bunny detects delegation and manages TLS", async () => {
    const mock = setup([
      {
        Id: 55,
        Domain: "customer.com",
        NameserversDetected: true,
        Records: [{ Id: 9, Type: 7, Name: "app", PullZoneId: 42, AutoSslIssuance: true }],
      },
    ]);
    const client = createDomainClient({
      provider: bunnyDns({
        accessKey: "key",
        target: { type: "pullZone", pullZoneId: 42 },
        apiUrl: API,
        fetch: mock.fetch,
      }),
    });

    const domain = await client.get("app.customer.com");
    expect(domain.status).toBe("active");
    expect(domain.verification.status).toBe("verified");
    expect(domain.certificate.status).toBe("unknown");
    expect(domain.records.every((r) => r.status === "valid")).toBe(true);
  });

  test("supports apex hostnames and wildcard record names", async () => {
    const mock = setup();
    const client = createDomainClient({
      provider: bunnyDns({
        accessKey: "key",
        target: { type: "a", value: ["203.0.113.10", "203.0.113.11"] },
        apiUrl: API,
        fetch: mock.fetch,
      }),
    });

    const apex = await client.add("customer.com");
    expect(apex.hostname).toBe("customer.com");
    const apexPuts = mock.calls
      .filter((c) => c.init?.method === "PUT")
      .map((c) => JSON.parse(String(c.init?.body)));
    expect(apexPuts).toEqual([
      expect.objectContaining({ Type: 0, Name: "", Value: "203.0.113.10" }),
      expect.objectContaining({ Type: 0, Name: "", Value: "203.0.113.11" }),
    ]);

    const wildcard = await client.add("*.customer.com");
    expect(wildcard.hostname).toBe("*.customer.com");
    const wildcardPut = mock.calls
      .filter((c) => c.init?.method === "PUT")
      .map((c) => JSON.parse(String(c.init?.body)))
      .find((r) => r.Name === "*");
    expect(wildcardPut).toMatchObject({ Type: 0, Name: "*" });
  });

  test("validates configuration and normalizes provider failures", async () => {
    expect(() => bunnyDns({ accessKey: "", target: { type: "cname", value: "x" } })).toThrow();
    expect(() =>
      bunnyDns({ accessKey: "key", target: { type: "a", value: [] } }),
    ).toThrow();

    const mock = mockFetch(() =>
      json({ Message: "slow down", ErrorKey: "rate.limited" }, 429, { "retry-after": "3" }),
    );
    const client = createDomainClient({
      provider: bunnyDns({
        accessKey: "key",
        target: { type: "cname", value: "cdn.b-cdn.net" },
        apiUrl: API,
        fetch: mock.fetch,
      }),
    });
    await expect(client.get("app.customer.com")).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryAfter: 3000,
    });
  });
});
