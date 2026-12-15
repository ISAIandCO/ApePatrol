import { describe, expect, it, vi } from "vitest";
import { SiemApiClient } from "../src/siem/api/client.js";
import { eventSearchScope } from "../src/siem/api/event-search.js";
import { buildProcessSearchPredicate } from "../src/siem/process/graph.js";
import { createSiemBackgroundFetch, createWorkspaceSiemFetch } from "../src/content/siem-transport.js";
import { proxySiemApiRequest, resolveAllowedSiemApiUrl } from "../src/background/siem-proxy.js";
import { createProcessPagination } from "@isaiandco/ape-share-core/graph/progressive";

const origin = "https://siem.example";
const v3 = "/api/events/v3/events/";
const v2 = "/api/events/v2/events";
const query = {
  where: "normalized = true", select: ["time", "event_src.host", "time"],
  timeFrom: 1767225600, timeTo: 1767226500, limit: 250,
};
const scope = eventSearchScope({ searchScope: {
  mode: "selected", searchSources: ["remote"], localSources: ["local"], groupIds: ["group"],
} });
const ok = () => Response.json({ events: [], errors: null });
const failure = status => Response.json({ message: "BadRequest" }, { status });
const makeClient = fetchImpl => new SiemApiClient(origin, { fetchImpl, xhrFactory: null });

describe("MP SIEM event search", () => {
  it.each(["content", "workspace"])("runs v3 through the %s transport and the background allowlist", async source => {
    const page = { errors: [], events: [{ _meta: { id: "1" }, time: 1767225601, "event_src.host": "example" }], totalCount: null, token: "query-id" };
    const fetchImpl = vi.fn(async () => Response.json(page));
    const runtime = { sendMessage: async message => ({
      ok: true, response: await proxySiemApiRequest(origin, message, { fetchImpl, xhrFactory: null }),
    }) };
    const client = makeClient(source === "content" ? createSiemBackgroundFetch(runtime)
      : createWorkspaceSiemFetch({ runtime, origin, workspaceId: "one" }));
    await expect(client.searchEvents({ ...query, order: "descending", offset: 250 })).resolves.toEqual(page);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url.href).toBe(origin + v3 + "?limit=250&offset=250&noCount=true");
    expect(options).toMatchObject({ credentials: "include", method: "POST", redirect: "error" });
    expect(JSON.parse(options.body)).toEqual({
      filter: "filter(normalized = true) | select(time, event_src.host) | sort(time desc)",
      timeFrom: query.timeFrom, timeTo: query.timeTo,
    });
  });

  it.each([404, 405, 410, 501])("learns v2 on %i and shares the decision across concurrent searches", async status => {
    const fetchImpl = vi.fn(async url => url.pathname === v3 ? failure(status) : ok());
    const client = makeClient(fetchImpl);
    const where = buildProcessSearchPredicate("desk'01");
    await Promise.all([client.searchEvents({ ...query, scope, where }), client.searchEvents({ ...query, offset: 250 })]);
    expect(fetchImpl.mock.calls.map(([url]) => url.pathname)).toEqual([v3, v2, v2]);
    const [modern, legacy, other] = fetchImpl.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(modern.filter).toBe(`filter(${where}) | select(time, event_src.host) | sort(time asc)`);
    expect(modern).toMatchObject({ ...scope, searchType: "selected" });
    expect(legacy).toEqual({
      ...scope, groupValues: [], timeFrom: query.timeFrom, timeTo: query.timeTo,
      filter: { select: ["time", "event_src.host"], where, groupBy: [], aggregateBy: [], distributeBy: [],
        top: null, aliases: { groupBy: {} }, orderBy: [{ field: "time", sortOrder: "ascending" }] },
    });
    expect(other.filter.where).toBe(query.where);
    expect(other.searchType).toBeUndefined();
    expect(fetchImpl.mock.calls[2][0].search).toBe("?limit=250&offset=250");
    client.clearCache();
    await client.searchEvents(query);
    expect(fetchImpl.mock.calls[3][0].pathname).toBe(v3);
  });

  it("can switch back after an upgrade without looping or sharing state across instances", async () => {
    const fetchImpl = vi.fn(async () => ok()).mockResolvedValueOnce(failure(404))
      .mockResolvedValueOnce(ok()).mockResolvedValueOnce(failure(405));
    const client = makeClient(fetchImpl);
    await client.searchEvents(query);
    await client.searchEvents(query);
    await client.searchEvents(query);
    expect(fetchImpl.mock.calls.map(([url]) => url.pathname)).toEqual([v3, v2, v2, v3, v3]);
    const unavailable = vi.fn(async () => failure(404));
    await expect(makeClient(unavailable).searchEvents(query)).rejects.toMatchObject({ status: 404 });
    expect(unavailable).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 403, 422, 429, 500, 503])("keeps scope and reports HTTP %i without replay", async status => {
    const fetchImpl = vi.fn(async () => failure(status));
    await expect(makeClient(fetchImpl).searchEvents({ ...query, scope })).rejects.toMatchObject({ status });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("recognises an explicit unsupported API version code, never a message substring", async () => {
    const fetchImpl = vi.fn(async () => ok())
      .mockResolvedValueOnce(Response.json({ message: "UnsupportedApiVersion" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: { code: "UnsupportedApiVersion" } }, { status: 400 }));
    const client = makeClient(fetchImpl);
    await expect(client.searchEvents(query)).rejects.toMatchObject({ status: 400 });
    await client.searchEvents(query);
    expect(fetchImpl.mock.calls.map(([url]) => url.pathname)).toEqual([v3, v3, v2]);
  });

  it("keeps the working v2 route after a bad predicate", async () => {
    const fetchImpl = vi.fn(async () => ok()).mockResolvedValueOnce(failure(404))
      .mockResolvedValueOnce(ok()).mockResolvedValueOnce(failure(400));
    const client = makeClient(fetchImpl);
    await client.searchEvents(query);
    await expect(client.searchEvents(query)).rejects.toMatchObject({ status: 400 });
    await client.searchEvents(query);
    expect(fetchImpl.mock.calls.map(([url]) => url.pathname)).toEqual([v3, v2, v2, v2]);
  });

  it("does not mistake errors or invalid data for an empty result", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({ events: [], errors: [{ message: "Invalid PDQL" }] }))
      .mockResolvedValueOnce(Response.json({ rows: [] })).mockResolvedValueOnce(Response.json({ events: [null] }))
      .mockResolvedValueOnce(new Response("<html>sign in</html>")).mockRejectedValueOnce(new Error("offline"));
    const client = makeClient(fetchImpl);
    await expect(client.searchEvents(query)).rejects.toThrow("Invalid PDQL");
    for (const kind of ["invalid-response", "invalid-response", "invalid-response", "network"]) {
      await expect(client.searchEvents(query)).rejects.toMatchObject({ kind });
    }
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it("stops on cancellation and rejects malformed column names before sending", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => { controller.abort(); return failure(404); });
    const client = makeClient(fetchImpl);
    await expect(client.searchEvents({ ...query, select: ["time) | limit(1"] })).rejects.toThrow("Invalid PDQL field");
    await expect(client.searchEvents({ ...query, order: "random" })).rejects.toThrow("Invalid event sort");
    await expect(client.searchEvents({ ...query, signal: controller.signal })).rejects.toThrow();
    await expect(client.searchEvents({ ...query, signal: controller.signal })).rejects.toMatchObject({ kind: "cancelled" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([2, 3])("paginates the graph via v%i until a short page with no additional count query", async version => {
    const requests = [];
    const client = makeClient(async (url, options) => {
      if (version === 2 && url.pathname === v3) return failure(404);
      const offset = Number(url.searchParams.get("offset"));
      requests.push({ offset, token: url.searchParams.get("token"), body: JSON.parse(options.body), path: url.pathname });
      const events = Array.from({ length: offset ? 2 : 250 }, (_, i) => ({ uuid: String(i + offset), time: i + offset }));
      return Response.json({ events, totalCount: null, errors: [], token: "optional" });
    });
    const { fetchProcessPages } = createProcessPagination({ identity: event => event.uuid, time: event => event.time });
    const result = await fetchProcessPages(client, query, { pageSize: 250, maxEvents: 1000 });
    expect(requests.map(r => r.offset)).toEqual([0, 250]);
    expect(requests[0].body).toEqual(requests[1].body);
    expect(requests.map(r => r.token)).toEqual([null, version === 3 ? "optional" : null]);
    expect(requests.every(r => r.path === (version === 3 ? v3 : v2))).toBe(true);
    expect(result).toMatchObject({ pages: 2, nextOffset: 252, exhausted: true });
    expect(result.events).toHaveLength(252);
  });

  it("isolates tokens by query, scope and offset and omits them from diagnostic paths", async () => {
    const fetchImpl = vi.fn(async url => url.searchParams.has("token") ? failure(400)
      : Response.json({ events: [{ uuid: "1" }], token: "secret/?&" }));
    const client = makeClient(fetchImpl);
    const first = { ...query, limit: 1 };
    await client.searchEvents(first);
    await client.searchEvents({ ...first, offset: 1, scope });
    await client.searchEvents({ ...first, offset: 1, where: "normalized = false" });
    await client.searchEvents({ ...first, offset: 3 });
    await client.searchEvents(first);
    await expect(client.searchEvents({ ...first, offset: 1 })).rejects.toMatchObject({
      status: 400, path: expect.not.stringContaining("token"), message: expect.not.stringContaining("secret"),
    });
    expect(fetchImpl.mock.calls.map(([url]) => url.searchParams.get("token"))).toEqual([null, null, null, null, null, "secret/?&"]);
  });

  it("does not downgrade after a missing continuation token", async () => {
    const fetchImpl = vi.fn(async () => ok())
      .mockResolvedValueOnce(Response.json({ events: [{ uuid: "1" }], token: "expired" }))
      .mockResolvedValueOnce(failure(404));
    const client = makeClient(fetchImpl);
    await client.searchEvents({ ...query, limit: 1 });
    await expect(client.searchEvents({ ...query, limit: 1, offset: 1 })).rejects.toMatchObject({ status: 404 });
    await client.searchEvents({ ...query, limit: 1, offset: 1 });
    expect(fetchImpl.mock.calls.map(([url]) => url.pathname)).toEqual([v3, v3, v3]);
    expect(fetchImpl.mock.calls[2][0].searchParams.has("token")).toBe(false);
  });

  it("does not replay a timed out event search", async () => {
    const fetchImpl = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const client = new SiemApiClient(origin, { fetchImpl, timeout: 5, xhrFactory: null });
    await expect(client.searchEvents(query)).rejects.toMatchObject({ kind: "timeout" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps the new proxy permission limited to event reads", () => {
    for (const path of [v3 + "aggregation", v3 + "delete", "/api/events/v3/table_lists"]) {
      expect(() => resolveAllowedSiemApiUrl(origin, path, "POST")).toThrow("not allowed");
    }
    expect(() => resolveAllowedSiemApiUrl(origin, v3, "GET")).toThrow("not allowed");
  });
});
