import { eventSearchRequest } from "./event-search.js";

export class SiemApiError extends Error {
  constructor(kind, message, details = {}) {
    super(message);
    this.name = "SiemApiError";
    this.kind = kind;
    this.status = details.status ?? null;
    this.path = details.path ?? null;
    this.cause = details.cause;
  }
}

const DEFAULT_TIMEOUT = 15000;
const PAGE_TOKEN_TTL = 60_000;
const MAX_PENDING_PAGES = 8;
const READ_ONLY_POST_PATHS = [
  "/api/events/v3/events/",
  "/api/events/v2/events",
  "/api/events/v2/events/count_distinct_field_values",
  "/api/assets_temporal_readmodel/v1/assets_grid",
];

function errorDetail(text, type = "") {
  text = String(text ?? "").trim();
  if (!text) return "";
  if (type.includes("json")) {
    try {
      const body = JSON.parse(text);
      const detail = body?.message ?? body?.error?.message ?? body?.error ?? body?.detail ?? body?.title;
      if (typeof detail === "string") return detail.replace(/\s+/g, " ").slice(0, 240);
    } catch { /* Fall through to safe plain text. */ }
  }
  return /[<>]/.test(text) ? "" : text.replace(/\s+/g, " ").slice(0, 240);
}

function httpError(method, path, status, text, type) {
  let kind = status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 404 ? "unsupported" : "http";
  if (status === 400 && type.includes("json")) {
    try {
      const body = JSON.parse(text);
      if ((body?.error?.code ?? body?.code) === "UnsupportedApiVersion") kind = "unsupported";
    } catch { /* An unstructured 400 is a request error. */ }
  }
  const detail = errorDetail(text, type);
  return new SiemApiError(kind, `${method} ${path} failed with HTTP ${status}${detail ? `: ${detail}` : ""}`, { status, path });
}

function validateEventPage(page, path) {
  const errors = page?.errors;
  if (errors && (typeof errors !== "object" || Object.keys(errors).length)) {
    const first = Array.isArray(errors) ? errors[0] : errors;
    const message = typeof first === "string" ? first : first?.message ?? first?.code;
    const detail = typeof message === "string" ? errorDetail(message) : "";
    throw new SiemApiError("query", `MP SIEM reported event search errors${detail ? `: ${detail}` : ""}`, { path });
  }
  const events = Array.isArray(page) ? page : page?.events;
  if (!Array.isArray(events) || events.some(item => !item || typeof item !== "object" || Array.isArray(item))) {
    throw new SiemApiError("invalid-response", `${path} returned an invalid event page`, { path });
  }
  return events;
}

export function filterAvailableEventFields(metadata, requested) {
  if (!Array.isArray(metadata?.fields)) return [...new Set(requested)];
  const available = new Set(metadata.fields.filter((field) => field?.filterable === true).map((field) => field.name));
  const selected = [...new Set(requested)].filter((field) => available.has(field) || field === "time" || field === "subevents");
  return selected.length ? selected : [...new Set(requested)];
}

function canRetryWithXhr(method, path) {
  if (method === "GET") return true;
  if (method !== "POST") return false;
  const pathname = new URL(path, "https://apepatrol.invalid").pathname;
  return READ_ONLY_POST_PATHS.includes(pathname);
}

export class SiemApiClient {
  constructor(origin, {
    timeout = DEFAULT_TIMEOUT,
    fetchImpl = fetch,
    xhrFactory = typeof XMLHttpRequest === "function" ? () => new XMLHttpRequest() : null,
  } = {}) {
    this.origin = new URL(origin).origin;
    this.timeout = timeout;
    this.fetchImpl = fetchImpl;
    this.xhrFactory = xhrFactory;
    this.cache = new Map();
  }

  clearCache() {
    this.cache.clear();
    this.eventApi = undefined;
  }

  requestWithXhr(path, { method, body, signal, timeout, url }) {
    return new Promise((resolve, reject) => {
      const xhr = this.xhrFactory();
      const abort = () => xhr.abort();
      const finish = (callback, value) => {
        signal?.removeEventListener("abort", abort);
        callback(value);
      };
      xhr.open(method, url);
      xhr.withCredentials = true;
      xhr.timeout = timeout;
      xhr.setRequestHeader("Accept", "application/json");
      if (body !== undefined) xhr.setRequestHeader("Content-Type", "application/json; charset=utf-8");
      xhr.onload = () => {
        if (xhr.status < 200 || xhr.status >= 300) {
          finish(reject, httpError(method, path, xhr.status, xhr.responseText, xhr.getResponseHeader("content-type") ?? ""));
          return;
        }
        if (xhr.status === 204) {
          finish(resolve, null);
          return;
        }
        const type = xhr.getResponseHeader("content-type") ?? "";
        if (!type.includes("json")) {
          finish(reject, new SiemApiError("invalid-response", `${path} did not return JSON`, { path }));
          return;
        }
        try {
          finish(resolve, JSON.parse(xhr.responseText));
        } catch (cause) {
          finish(reject, new SiemApiError("invalid-response", `${path} returned invalid JSON`, { path, cause }));
        }
      };
      xhr.onerror = () => finish(reject, new SiemApiError("network", `${method} ${path} failed using both Fetch and XHR`, { path }));
      xhr.ontimeout = () => finish(reject, new SiemApiError("timeout", `${method} ${path} timed out`, { path }));
      xhr.onabort = () => finish(reject, new SiemApiError("cancelled", `${method} ${path} was cancelled`, { path }));
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else xhr.send(body === undefined ? null : JSON.stringify(body));
    });
  }

  async request(path, { method = "GET", body, signal, timeout = this.timeout, pageToken } = {}) {
    if (signal?.aborted) throw new SiemApiError("cancelled", `${method} ${path} was cancelled`, { path });
    // Keep the optional search token out of diagnostic paths.
    const url = new URL(path, this.origin);
    if (pageToken) url.searchParams.set("token", pageToken);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), timeout);
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await this.fetchImpl(url, {
        method,
        credentials: "include",
        headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json; charset=utf-8" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw httpError(method, path, response.status, text, response.headers.get("content-type") ?? "");
      }
      if (response.status === 204) return null;
      const type = response.headers.get("content-type") ?? "";
      if (!type.includes("json")) throw new SiemApiError("invalid-response", `${path} did not return JSON`, { path });
      try {
        return await response.json();
      } catch (cause) {
        throw new SiemApiError("invalid-response", `${path} returned invalid JSON`, { path, cause });
      }
    } catch (error) {
      if (error instanceof SiemApiError) throw error;
      if (controller.signal.aborted) {
        const kind = signal?.aborted ? "cancelled" : "timeout";
        throw new SiemApiError(kind, `${method} ${path} ${kind === "timeout" ? "timed out" : "was cancelled"}`, { path, cause: error });
      }
      // Some MP SIEM builds accept authenticated XMLHttpRequest but terminate Fetch.
      // Retry only reads: automatically replaying writes could duplicate mutations.
      if (this.xhrFactory && canRetryWithXhr(method, path)) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        return this.requestWithXhr(path, { method, body, signal, timeout, url });
      }
      const detail = typeof error?.message === "string" ? `: ${error.message}` : "";
      throw new SiemApiError("network", `${method} ${path} failed${detail}`, { path, cause: error });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async cached(key, ttl, loader) {
    const existing = this.cache.get(key);
    if (existing && existing.expires > Date.now()) return existing.value;
    const value = await loader();
    this.cache.set(key, { value, expires: Date.now() + ttl });
    return value;
  }

  getEventMetadata(options) {
    return this.cached("eventMetadata", 30 * 60_000, () => this.request("/api/events/v2/events_metadata", options));
  }

  async searchEvents(query) {
    // The graph starts broad and focused searches together. Share only the
    // version decision, never another query's page, error or cancellation.
    const state = this.eventApi ??= { pages: new Map() };
    while (state.pending) await state.pending;
    if (state.version) return this.searchEventPage(query, state);
    const first = this.searchEventPage(query, state);
    state.pending = first.then(() => {}, () => {});
    try { return await first; }
    finally { delete state.pending; }
  }

  async searchEventPage(query, state) {
    const preferred = state.version ?? 3;
    let continuing = false;
    const load = async version => {
      const { path, body, limit, offset } = eventSearchRequest(version, query);
      // A token is only an optimisation for the next page of this exact query.
      const key = version === 3 ? JSON.stringify(body) : null;
      const next = state.pages.get(key);
      const pageToken = next && next.offset === offset && next.expires > Date.now() ? next.token : undefined;
      continuing = Boolean(pageToken);
      state.pages.delete(key);
      const page = await this.request(path, { method: "POST", body, signal: query.signal, pageToken });
      if (query.signal?.aborted) throw new SiemApiError("cancelled", "Event search was cancelled", { path });
      const events = validateEventPage(page, path);
      if (version === 2) state.pages.clear();
      if (version === 3 && events.length === limit && typeof page.token === "string" && page.token) {
        if (state.pages.size >= MAX_PENDING_PAGES) state.pages.delete(state.pages.keys().next().value);
        state.pages.set(key, { token: page.token, offset: offset + events.length, expires: Date.now() + PAGE_TOKEN_TTL });
      }
      state.version = version;
      return page;
    };
    try {
      return await load(preferred);
    } catch (error) {
      if (query.signal?.aborted) throw new SiemApiError("cancelled", "Event search was cancelled", { cause: error });
      // BadRequest also covers bad PDQL, unavailable fields and invalid ranges.
      // A missing continuation may refer to an expired token, not the route.
      if (continuing && [404, 410].includes(error.status)) throw error;
      if (error.kind !== "unsupported" && ![405, 410, 501].includes(error.status)) throw error;
      if (state.version === preferred) delete state.version;
      return load(preferred === 3 ? 2 : 3);
    }
  }

  countDistinctEventFields({ where, fields, timeFrom, timeTo, top = null, signal }) {
    return this.request("/api/events/v2/events/count_distinct_field_values", {
      method: "POST",
      body: { filter: where, fields, timeFrom, timeTo, top },
      signal,
    });
  }

  getRegisteredApplications(options) {
    return this.cached("registeredApps", 10 * 60_000, () => this.request("/api/tenants/v2/menu", options));
  }

  getTableLists(options) {
    return this.cached("tableLists", 5 * 60_000, () => this.request("/api/events/v2/table_lists", options));
  }

  getCurrentUser(options) {
    return this.cached("currentUser", 5 * 60_000, () => this.request("/api/account/userinfo", options));
  }

  getCorrelationRule(name, options) {
    return this.cached(`rule:${name}`, 10 * 60_000, () => this.request(`/api/siem/v2/rules/correlation/${encodeURIComponent(name)}`, options));
  }

  getFilterHierarchy(options) {
    return this.cached("filterHierarchy", 5 * 60_000, () => this.request("/api/v2/events/filters_hierarchy", options));
  }

  getSavedFilter(id, options) {
    return this.request(`/api/v3/events/filters/${encodeURIComponent(id)}?withRemoved=false`, options);
  }

  getAssets(query, options = {}) {
    return this.request("/api/assets_temporal_readmodel/v1/assets_grid", { ...options, method: "POST", body: query });
  }

  getAssetGridData(token, { limit = 1, ...options } = {}) {
    return this.request(`/api/assets_temporal_readmodel/v1/assets_grid/data?limit=${Math.max(1, Math.min(limit, 100))}&pdqlToken=${encodeURIComponent(token)}`, options);
  }

  discoverEdrAgent(agentId, options = {}) {
    return this.cached(`edr:${agentId}`, 5 * 60_000, () => this.request(`/api/edr/v1/agents/${encodeURIComponent(agentId)}/discovery`, options));
  }

}
