import { describe, expect, it, vi } from "vitest";
import { SiemApiClient } from "../src/siem/api/client.js";
import { eventSearchScope } from "../src/siem/api/event-search.js";
import { searchProcessPage } from "../src/siem/process/search.js";
import { buildProcessSearchPredicate } from "../src/siem/process/graph.js";
import { createSiemBackgroundFetch, createWorkspaceSiemFetch } from "../src/content/siem-transport.js";
import { proxySiemApiRequest, resolveAllowedSiemApiUrl } from "../src/background/siem-proxy.js";
import { createProcessPagination } from "@isaiandco/ape-share-core/graph/progressive";

const origin = "https://siem.example";
const v3 = "/api/events/v3/events";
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
    expect(url.href).toBe(origin + v3 + "?offset=250&limit=250&noCount=true");
    expect(options).toMatchObject({ credentials: "include", method: "POST", redirect: "error" });
    expect(options.headers).toEqual({
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json",
      "x-request-initiator": "siem",
    });
    expect(JSON.parse(options.body)).toEqual({
      filter: "filter(normalized = true) | select(time, event_src.host) | sort(time desc)",
      timeFrom: query.timeFrom, timeTo: query.timeTo,
    });
  });

  it("matches the native 27.6.40521 POST on the actual background XHR path", async () => {
    const xhr = {
      open: vi.fn(), setRequestHeader: vi.fn(), getResponseHeader: () => "application/json",
      send: vi.fn(function send() {
        this.status = 200;
        this.responseText = '{"events":[]}';
        this.onload();
      }),
    };
    const runtime = { sendMessage: async message => ({
      ok: true, response: await proxySiemApiRequest(origin, {
        ...message, headers: { Cookie: "not-forwarded", "x-request-initiator": "untrusted" },
      }, { xhrFactory: () => xhr }),
    }) };
    // Sanitised 27.6.40521 capture with a shortened native projection.
    await makeClient(createSiemBackgroundFetch(runtime)).searchEvents({
      ...query, timeTo: query.timeFrom, order: "descending",
      where: 'event_src.host = "lab.example" AND msgid = "execve"',
      select: ["_checkpoint", "_presentation", "_whitelisting", "event_src.host", "msgid", "text", "time", "uuid"],
    });
    expect(xhr.open).toHaveBeenCalledWith("POST", origin + "/api/events/v3/events?offset=0&limit=250&noCount=true");
    expect(xhr.setRequestHeader.mock.calls).toEqual([
      ["Accept", "application/json, text/plain, */*"],
      ["Content-Type", "application/json"],
      ["x-request-initiator", "siem"],
    ]);
    expect(xhr.withCredentials).toBe(true);
    expect(xhr.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(xhr.send.mock.calls[0][0])).toEqual({
      filter: 'filter(event_src.host = "lab.example" AND msgid = "execve") | select(_checkpoint, _presentation, _whitelisting, event_src.host, msgid, text, time, uuid) | sort(time desc)',
      timeFrom: query.timeFrom, timeTo: query.timeFrom,
    });
  });

  it("uses native string identifiers and only known graph fields when metadata is unavailable", async () => {
    const fetchImpl = vi.fn(async url => url.pathname.endsWith("events_metadata") ? failure(404) : ok());
    const client = makeClient(fetchImpl);
    const host = 'desk"01\\test';
    await searchProcessPage(client, { ...query, where: { kind: "processes", host } }, {});
    await searchProcessPage(client, { ...query, where: { kind: "relations", direction: "both",
      events: [{ "event_src.host": host, "subject.process.id": 42, "subject.process.parent.id": "003" }],
    } }, {});
    const posts = fetchImpl.mock.calls.filter(([, options]) => options.method === "POST");
    expect(posts).toHaveLength(2);
    for (const [url, options] of posts) {
      expect(url.pathname).toBe(v3);
      const body = JSON.parse(options.body);
      expect(body).toMatchObject({ timeFrom: query.timeFrom, timeTo: query.timeTo });
      expect(body.filter).toContain(`event_src.host = ${JSON.stringify(host)}`);
      expect(body.filter).toContain('(msgid = "1") or (msgid = "4688") or (msgid = "execve")');
      expect(body.filter).toContain("correlation_name = null");
      expect(body.filter).not.toMatch(/event_src\.(product|os)/);
      expect(body.filter).toContain(" | sort(time asc)");
    }
    const focused = JSON.parse(posts[1][1].body).filter;
    expect(focused).toContain('subject.process.id = "003"');
    expect(focused).toContain('subject.process.parent.id = "42"');
  });

  it("restores legacy predicates and selection on a v2-only graph search", async () => {
    const fetchImpl = vi.fn(async url => url.pathname === v2 ? ok() : failure(404));
    const client = makeClient(fetchImpl);
    const where = { kind: "relations", direction: "children", events: [{ "event_src.host": "lab", "object.process.id": 42 }] };
    await searchProcessPage(client, { ...query, where }, {});
    const posts = fetchImpl.mock.calls.filter(([, options]) => options.method === "POST");
    expect(posts.map(([url]) => url.pathname)).toEqual([v3, v2]);
    const legacy = JSON.parse(posts[1][1].body).filter;
    expect(legacy.where).toContain("msgid in [1, 4688]");
    expect(legacy.where).toContain("object.process.parent.id = 42");
    expect(legacy.select).toContain("event_src.os");
  });

  it("selects optional fields when available on a v3 deployment", async () => {
    const fields = ["uuid", "time", "event_src.host", "event_src.os", "msgid"].map(name => ({ name }));
    const fetchImpl = vi.fn(async url => url.pathname === v3 ? ok() : Response.json({ fields }));
    await searchProcessPage(makeClient(fetchImpl), { ...query, where: { kind: "processes", host: "lab" } }, {});
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).filter).toContain("select(uuid, time, msgid, event_src.host, event_src.os)");
  });

  it("shows a sanitised graph filter on bare v3 BadRequest and never retries a 400", async () => {
    const fetchImpl = vi.fn(async url => url.pathname === v3 ? failure(400) : Response.json({ fields: [] }));
    const client = makeClient(fetchImpl);
    const where = { kind: "relations", events: [{ "event_src.host": 'private"secret', "object.process.id": 987654 }] };
    const error = await searchProcessPage(client, { ...query, where }, {
      searchScope: { mode: "selected", groupIds: ["hidden-group"] },
    }).catch(err => err);
    expect(error.message).toContain("BadRequest");
    expect(error.message).toContain('object.process.id = "…"');
    expect(error.message).toContain("select(uuid, time, msgid");
    expect(error.message).not.toMatch(/private|secret|987654|hidden-group/);
    expect(fetchImpl.mock.calls.map(([url]) => url.pathname)).toEqual(["/api/events/v2/events_metadata", v3]);
  });

  it("shares concurrent graph metadata requests and releases a failed lookup", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(failure(404)).mockResolvedValueOnce(Response.json({ fields: [] }));
    const client = makeClient(fetchImpl);
    await Promise.allSettled([client.getEventMetadata(), client.getEventMetadata()]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(client.getEventMetadata()).resolves.toEqual({ fields: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([200, 400])("shows the inner MaxPatrol validation error on HTTP %i without replay", async status => {
    const fetchImpl = vi.fn(async () => Response.json({
      message: "BadRequest", code: 400, token: "secret", errors: [
        { error: { type: "Pdql.FieldNotFound.Error", message: "Unknown field", field: "bad.name", text: "private query" } },
        { error: { type: "Pdql.Format.Error", startIndex: 0 } },
      ],
    }, { status }));
    const failed = await makeClient(fetchImpl).searchEvents(query).catch(error => error);
    expect(failed.message).toContain("Pdql.FieldNotFound.Error · Unknown field · bad.name");
    expect(failed.message).toContain("Pdql.Format.Error · startIndex=0");
    expect(failed.message).not.toMatch(/secret|private query/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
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
    for (const path of [v3 + "/aggregation", v3 + "/delete", v3 + "/", "/api/events/v3/table_lists"]) {
      expect(() => resolveAllowedSiemApiUrl(origin, path, "POST")).toThrow("not allowed");
    }
    expect(() => resolveAllowedSiemApiUrl(origin, v3, "GET")).toThrow("not allowed");
  });
});
