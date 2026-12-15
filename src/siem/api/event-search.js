import { validatePdqlField } from "../../shared/pdql/escape.js";

function apiTime(value) {
  if (value === undefined || value === null) return value;
  if (typeof value === "number") return value;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new TypeError("Invalid SIEM event search time range");
  return Math.floor(timestamp / 1000);
}

export function eventSearchScope({ searchScope } = {}) {
  if (searchScope?.mode === "all") return { searchType: "all" };
  if (searchScope?.mode !== "selected") return {};
  const { searchSources, localSources, groupIds } = searchScope;
  return { searchType: "selected", searchSources, localSources, groupIds };
}

function pipeline(where, fields, orderBy) {
  const stages = [];
  if (where?.trim()) stages.push(`filter(${where})`);
  stages.push(`select(${fields.map(validatePdqlField).join(", ")})`);
  const sort = orderBy.map(({ field, sortOrder }) => {
    if (!["ascending", "descending"].includes(sortOrder)) throw new TypeError("Invalid event sort order");
    return `${validatePdqlField(field)} ${sortOrder === "ascending" ? "asc" : "desc"}`;
  });
  if (sort.length) stages.push(`sort(${sort.join(", ")})`);
  return stages.join(" | ");
}

export function eventSearchRequest(version, {
  where, select, timeFrom, timeTo, limit = 1000, offset = 0, order = "ascending", orderBy, scope = {},
}) {
  const fields = [...new Set(select)];
  const sorting = orderBy ?? [{ field: "time", sortOrder: order }];
  limit = Math.max(1, Math.min(Math.trunc(limit), 10000));
  offset = Math.max(0, Math.trunc(offset));
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)) throw new TypeError("Invalid event page");
  const page = `limit=${limit}&offset=${offset}`;
  const body = { timeFrom: apiTime(timeFrom), timeTo: apiTime(timeTo) };
  for (const key of ["searchType", "searchSources", "localSources", "groupIds"]) {
    if (scope[key] !== undefined && scope[key] !== null) body[key] = scope[key];
  }
  if (version === 3) {
    body.filter = pipeline(where, fields, sorting);
    return { path: `/api/events/v3/events/?${page}&noCount=true`, body, limit, offset };
  }
  body.filter = {
    select: fields, where, orderBy: sorting,
    groupBy: [], aggregateBy: [], distributeBy: [], top: null, aliases: { groupBy: {} },
  };
  body.groupValues = [];
  return { path: `/api/events/v2/events?${page}`, body, limit, offset };
}
