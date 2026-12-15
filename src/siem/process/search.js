import { filterAvailableEventFields } from "../api/client.js";
import { eventSearchRequest, eventSearchScope } from "../api/event-search.js";
import { buildProcessRelationPredicate, buildProcessSearchPredicate } from "./graph.js";

const PROCESS_FIELDS = [
  "uuid", "time", "msgid", "event_src.host", "object.id", "object.name",
  "event_src.product", "event_src.os", "object.process.fullpath", "subject.process.fullpath",
  "object.process.id", "object.process.parent.id", "object.process.guid", "object.process.parent.guid",
  "subject.process.id", "subject.process.parent.id", "subject.process.guid", "subject.process.parent.guid",
  "object.process.name", "object.process.parent.name", "object.process.cmdline", "subject.process.name", "subject.process.cmdline",
  "object.process.path", "subject.process.path", "subject.account.name", "object.account.name",
  "object.account.session_id", "correlation_name",
];

// These optional legacy fields were absent from the native 27.6 projection.
const NATIVE_FIELDS = [
  ...PROCESS_FIELDS.filter(field => !["event_src.product", "event_src.os"].includes(field)),
  "event_src.vendor", "event_src.subsys",
];

export async function searchProcessPage(client, query, settings) {
  const intent = query.where;
  const predicate = version => intent.kind === "processes" ? buildProcessSearchPredicate(intent.host, version)
    : buildProcessRelationPredicate(intent.events, intent.direction, version);
  const metadata = await client.getEventMetadata().catch(() => null);
  const select = filterAvailableEventFields(metadata, PROCESS_FIELDS);
  const nativeFields = metadata?.fields?.length
    ? filterAvailableEventFields(metadata, [...NATIVE_FIELDS, "event_src.product", "event_src.os"]) : NATIVE_FIELDS;
  const request = {
    ...query, where: predicate(2), select, scope: eventSearchScope(settings),
    v3: { where: predicate(3), select: nativeFields },
  };
  try { return await client.searchEvents(request); }
  catch (error) {
    // The local graph error card may be the only diagnostic when Core returns
    // bare BadRequest. Omit scope IDs, time values, host, PID and GUID literals.
    if (error.status === 400 && error.path?.startsWith("/api/events/v3/")) {
      const { body } = eventSearchRequest(3, request);
      const shape = body.filter.replace(/"(?:\\.|[^"\\])*"/g, '"…"').slice(0, 1800);
      error.message += `\nPDQL (${body.searchType ?? "default"}, значения скрыты)\n${shape}`;
    }
    throw error;
  }
}
