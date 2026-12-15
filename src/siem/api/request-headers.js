export const EVENTS_V3_PATH = "/api/events/v3/events";

// The extension background reconstructs the request. Derive headers here in
// both transports, without forwarding arbitrary headers from content scripts.
export function siemRequestHeaders(url, method, body) {
  if (method === "POST" && url.pathname === EVENTS_V3_PATH) {
    return {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json",
      "x-request-initiator": "siem",
    };
  }
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json; charset=utf-8";
  return headers;
}
