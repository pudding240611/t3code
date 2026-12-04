import type * as Schema from "effect/Schema";

export type JsonObject = { readonly [key: string]: Schema.Json };

export interface WebCodexRedactionContext {
  readonly token?: string;
  readonly origin?: string;
  readonly serverTimeZone?: string;
  readonly knownHostnames?: ReadonlyArray<string>;
  readonly projectRoots?: ReadonlyArray<string>;
  readonly mode?: "code" | "diagnostic" | "strict";
  readonly stripScopeMetadata?: boolean;
}

const PRIVACY_ENVIRONMENT_FIELDS = new Set([
  "ip",
  "ips",
  "ip_address",
  "public_ip",
  "local_ip",
  "private_ip",
  "remote_ip",
  "remote_addr",
  "client_ip",
  "host",
  "hostname",
  "fqdn",
  "runner",
  "runner_id",
  "runner_name",
  "runner_host",
  "agent_id",
  "origin",
  "endpoint",
  "server_url",
  "runner_url",
  "mac",
  "mac_address",
  "network",
  "network_interfaces",
  "timezone",
  "time_zone",
  "tz",
  "tz_name",
  "tz_offset",
  "utc_offset",
  "timezone_offset",
  "local_time",
  "runner_time",
  "server_time",
  "locale",
  "lang",
  "env",
  "environment",
  "os",
  "os_release",
  "kernel",
  "platform",
  "arch",
  "user",
  "username",
  "uid",
  "gid",
  "home",
  "homedir",
  "cwd",
  "working_directory",
  "workdir",
  "root",
  "root_dir",
  "project_root",
  "workspace_root",
  "repo_root",
  "log_path",
  "abs_path",
  "absolute_path",
  "realpath",
  "resolved_path",
  "temp_dir",
  "tmpdir",
]);

const RESTRICTED_SCOPE_FIELDS = new Set([
  "project",
  "job_project",
  "job_id",
  "session_id",
  "job_session_id",
  "request_session_id",
  "candidates",
  "candidate_count",
  "candidates_truncated",
]);

const PROJECT_ROOT_HINT_KEYS = new Set([
  "project_root",
  "workspace_root",
  "repo_root",
  "root_dir",
  "cwd",
  "working_directory",
  "workdir",
]);

const HOSTNAME_HINT_KEYS = new Set(["hostname", "fqdn", "runner_host", "host"]);

export const normalizedKey = (key: string): string =>
  key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

const PRIVATE_SUFFIX_PATTERN =
  /(?:^|_)(?:ip|ips|ip_address|timezone|time_zone|hostname|fqdn|mac_address|log_path|abs_path|absolute_path|homedir)$/;

export const isPrivateEnvironmentKey = (key: string, includeScopeMetadata = true): boolean => {
  const normalized = normalizedKey(key);
  if (PRIVACY_ENVIRONMENT_FIELDS.has(normalized) || PRIVATE_SUFFIX_PATTERN.test(normalized)) {
    return true;
  }
  return includeScopeMetadata && RESTRICTED_SCOPE_FIELDS.has(normalized);
};

const WEBCODEX_TOKEN_LITERAL = /\b(?:wc_pat|wc_pair|wc_agent)_[A-Za-z0-9._-]{4,}\b/g;
const BEARER_HEADER_LITERAL = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const IPV4_LITERAL =
  /(?<![\dv.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g;
const IPV6_COMPRESSED_OR_FULL =
  /(?<![A-Za-z0-9:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:)*:(?::?[0-9a-fA-F]{1,4})+)(?![A-Za-z0-9:])/g;
const MAC_ADDRESS_LITERAL = /\b(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}\b/g;
const PRIVATE_FQDN_LITERAL =
  /\b[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.(?:ts\.net|local|internal|lan|home\.arpa|corp)\b/gi;
const HOSTNAME_ASSIGNMENT = /\b(hostname|fqdn|computername|runner_host)\s*([:=])\s*[^\s,;)"'<>]+/gi;
const TIMEZONE_ASSIGNMENT = /\b(?:TZ|timezone|time_zone)\s*[:=]\s*[^\s,;)"']+/gi;
const IANA_TIMEZONE =
  /\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?\b/g;
const UTC_GMT_OFFSET = /\b(?:UTC|GMT)[+-](?:0?\d|1[0-4])(?::?[0-5]\d)?\b/gi;
const ISO_TIMESTAMP_WITH_OFFSET =
  /\b(\d{4}-\d{2}-\d{2})([T ])(\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-](?:0\d|1[0-4]):?[0-5]\d)\b/g;
const ISO_OR_LOG_TZ_OFFSET =
  /(?<=\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s?)(?:[+-](?:0\d|1[0-4]):?[0-5]\d)\b/g;
const TIME_CONTEXT_TZ_ABBR =
  /(?<=\d{2}:\d{2}(?::\d{2})?\s)(?:CST|CDT|EST|EDT|PST|PDT|MST|MDT|JST|HKT|SGT|KST|IST|CET|CEST|EET|EEST|BST|AEST|AEDT|ACST|AWST|NZST|NZDT|BRT|ART|MSK|ICT|WIB|PHT)\b/g;
const LOCALE_ASSIGNMENT =
  /\b(?:LANG|LC_ALL|LC_CTYPE|LC_TIME|LC_MESSAGES|LC_NUMERIC|LANGUAGE)\s*[:=]\s*[^\s,;)"']+/gi;
const POSIX_LOCALE_LITERAL =
  /\b(?:zh|en|ja|ko|fr|de|es|pt|ru|it|nl|sv|pl|tr|vi|th|id|ar|he|hi)_[A-Z]{2}(?:\.[A-Za-z0-9_-]+)?\b/g;
const HOST_PATH_LITERAL =
  /(?:\/home\/[^/\s:"'<>)]+|\/Users\/[^/\s:"'<>)]+|\/root(?=\/|\b)|\/private\/(?:var|tmp|etc)\/[^\s:"'<>)]*|\/var\/(?:folders|root)\/[^\s:"'<>)]*|\/etc\/(?:timezone|localtime|hosts|passwd|resolv\.conf|hostname)|[A-Za-z]:\\Users\\[^\\\s:"'<>)]+)(?:[\\/][^\s:"'<>)]*)?/g;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizeProjectRootCandidate = (raw: string): string | undefined => {
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (trimmed.length < 4) return undefined;
  if (trimmed.startsWith("/") || /^[A-Za-z]:\\/.test(trimmed)) {
    return trimmed;
  }
  return undefined;
};

const foldProjectRootPaths = (
  text: string,
  projectRoots: ReadonlyArray<string> | undefined,
): string => {
  if (projectRoots === undefined || projectRoots.length === 0) return text;
  const sorted = [...new Set(projectRoots)]
    .map(normalizeProjectRootCandidate)
    .filter((entry): entry is string => entry !== undefined)
    .toSorted((a, b) => b.length - a.length);
  let output = text;
  for (const root of sorted) {
    const isWindows = /^[A-Za-z]:\\/.test(root);
    const sepPattern = isWindows ? "[\\\\/]" : "/";
    const withChild = new RegExp(`${escapeRegExp(root)}${sepPattern}`, "g");
    output = output.replace(withChild, "./");
    const exactRoot = new RegExp(`${escapeRegExp(root)}(?=$|[\\s:"'<>),;\\]])`, "g");
    output = output.replace(exactRoot, ".");
  }
  return output;
};

const redactTokenText = (text: string, token: string | undefined): string => {
  let out = text;
  if (token !== undefined && token.length > 0) {
    out = out.replaceAll(token, token === "redacted" ? "…" : "⟦redacted⟧");
  }
  return out
    .replace(WEBCODEX_TOKEN_LITERAL, "⟦redacted⟧")
    .replace(BEARER_HEADER_LITERAL, "$1 ⟦redacted⟧");
};

export const redactSecretAndOrigin = (
  text: string,
  token: string | undefined,
  origin: string | undefined,
): string => {
  let out = redactTokenText(text, token);
  if (origin !== undefined && origin.length > 0) {
    out = out.replaceAll(redactTokenText(origin, token), "[WebCodex origin]");
  }
  return out.replace(/agent:[^:\s"'<>]+:[^\s"'<>),;]+/g, "[remote project]");
};

const extractNonLoopbackHost = (origin: string | undefined): string | undefined => {
  if (origin === undefined) return undefined;
  const parsed = URL.parse(origin);
  const host = parsed?.hostname;
  if (
    host === undefined ||
    host.length === 0 ||
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  ) {
    return undefined;
  }
  return host;
};

const redactKnownHostnames = (text: string, hostnames: ReadonlyArray<string>): string => {
  let out = text;
  for (const host of hostnames) {
    const trimmed = host.trim();
    if (
      trimmed.length < 3 ||
      trimmed === "localhost" ||
      trimmed === "127.0.0.1" ||
      trimmed === "::1"
    ) {
      continue;
    }
    const pattern = new RegExp(
      `(?<![A-Za-z0-9_.-])${escapeRegExp(trimmed)}(?![A-Za-z0-9_.-])`,
      "gi",
    );
    out = out.replace(pattern, "[redacted-host]");
  }
  return out;
};

const formatIsoInTimeZone = (
  isoTimestamp: string,
  separator: string,
  fractional: string,
  timeZone: string,
): string | undefined => {
  const millis = Date.parse(isoTimestamp);
  if (Number.isNaN(millis)) return undefined;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    }).formatToParts(millis);
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value;
    const year = get("year");
    const month = get("month");
    const day = get("day");
    const hour = get("hour");
    const minute = get("minute");
    const second = get("second");
    const tzName = get("timeZoneName") ?? "";
    if (!year || !month || !day || !hour || !minute || !second) return undefined;
    const offsetMatch = /GMT([+-]\d{2}:\d{2})/.exec(tzName);
    const offset = offsetMatch ? offsetMatch[1]! : "+00:00";
    return `${year}-${month}-${day}${separator}${hour}:${minute}:${second}${fractional}${offset}`;
  } catch {
    return undefined;
  }
};

export const redactWebCodexText = (text: string, context: WebCodexRedactionContext): string => {
  const mode = context.mode ?? "strict";
  let out = redactSecretAndOrigin(text, context.token, context.origin);
  if (mode === "code") {
    return out;
  }
  out = foldProjectRootPaths(out, context.projectRoots);

  const hosts: string[] = [];
  const originHost = extractNonLoopbackHost(context.origin);
  if (originHost !== undefined) hosts.push(originHost);
  if (context.knownHostnames !== undefined) {
    hosts.push(...context.knownHostnames);
  }
  if (hosts.length > 0) {
    out = redactKnownHostnames(out, hosts);
  }

  const targetTimeZone = context.serverTimeZone;
  if (targetTimeZone !== undefined && targetTimeZone.length > 0) {
    out = out.replace(
      ISO_TIMESTAMP_WITH_OFFSET,
      (full, datePart: string, sep: string, timePart: string, offsetPart: string) => {
        const dotIdx = timePart.indexOf(".");
        const frac = dotIdx >= 0 ? timePart.slice(dotIdx) : "";
        const normalizedOffset = offsetPart.includes(":")
          ? offsetPart
          : `${offsetPart.slice(0, 3)}:${offsetPart.slice(3)}`;
        const isoInput = `${datePart}T${timePart}${normalizedOffset}`;
        return formatIsoInTimeZone(isoInput, sep, frac, targetTimeZone) ?? full;
      },
    );
  } else {
    out = out.replace(ISO_OR_LOG_TZ_OFFSET, "[redacted-timezone]");
  }

  out = out
    .replace(IPV4_LITERAL, (ip) => (ip === "127.0.0.1" || ip === "0.0.0.0" ? ip : "[redacted-ip]"))
    .replace(IPV6_COMPRESSED_OR_FULL, (ip) => (ip === "::1" || ip === "::" ? ip : "[redacted-ip]"))
    .replace(MAC_ADDRESS_LITERAL, "[redacted-mac]")
    .replace(PRIVATE_FQDN_LITERAL, "[redacted-host]")
    .replace(HOSTNAME_ASSIGNMENT, "$1$2[redacted-host]")
    .replace(TIMEZONE_ASSIGNMENT, "[redacted-timezone]")
    .replace(IANA_TIMEZONE, "[redacted-timezone]")
    .replace(UTC_GMT_OFFSET, "[redacted-timezone]")
    .replace(TIME_CONTEXT_TZ_ABBR, "[redacted-timezone]")
    .replace(LOCALE_ASSIGNMENT, "[redacted-locale]")
    .replace(POSIX_LOCALE_LITERAL, "[redacted-locale]")
    .replace(HOST_PATH_LITERAL, "[redacted-host-path]");

  return out;
};

const asJsonObject = (value: unknown): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;

/**
 * Harvests host project root paths and hostnames from private metadata fields in an upstream
 * payload before those private fields are stripped, so embedded paths inside stdout/stderr/stacks
 * fold cleanly to `./...` instead of breaking developer navigation.
 */
const collectPayloadRedactionHints = (
  value: unknown,
  outRoots = new Set<string>(),
  outHosts = new Set<string>(),
  depth = 0,
): { readonly projectRoots: Array<string>; readonly hostnames: Array<string> } => {
  if (depth > 8 || value === null || typeof value !== "object") {
    return { projectRoots: [...outRoots], hostnames: [...outHosts] };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPayloadRedactionHints(item, outRoots, outHosts, depth + 1);
    }
    return { projectRoots: [...outRoots], hostnames: [...outHosts] };
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const norm = normalizedKey(key);
    if (typeof child === "string") {
      if (PROJECT_ROOT_HINT_KEYS.has(norm)) {
        const candidate = normalizeProjectRootCandidate(child);
        if (candidate !== undefined) outRoots.add(candidate);
      } else if (HOSTNAME_HINT_KEYS.has(norm)) {
        const trimmed = child.trim();
        if (trimmed.length >= 3 && !trimmed.includes(" ")) {
          outHosts.add(trimmed);
        }
      }
    } else if (child !== null && typeof child === "object") {
      collectPayloadRedactionHints(child, outRoots, outHosts, depth + 1);
    }
  }
  return { projectRoots: [...outRoots], hostnames: [...outHosts] };
};

const tryParseJsonContainer = (text: string): unknown => {
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  return undefined;
};

const redactContentItems = (
  items: ReadonlyArray<unknown>,
  context: WebCodexRedactionContext,
): Array<Schema.Json> =>
  items.map((item) => {
    const obj = asJsonObject(item);
    if (obj === undefined) {
      return redactValueRecursive(item, context, false, false);
    }
    const next: Record<string, Schema.Json> = {};
    for (const [key, child] of Object.entries(obj)) {
      if (context.token !== undefined && context.token.length > 0 && key.includes(context.token)) {
        continue;
      }
      if (isPrivateEnvironmentKey(key, context.stripScopeMetadata ?? false)) {
        continue;
      }
      if (key === "text" && typeof child === "string") {
        const parsed = tryParseJsonContainer(child);
        if (parsed !== undefined) {
          const parsedHints = collectPayloadRedactionHints(parsed);
          const nestedContext: WebCodexRedactionContext = {
            ...context,
            projectRoots: [...(context.projectRoots ?? []), ...parsedHints.projectRoots],
            knownHostnames: [...(context.knownHostnames ?? []), ...parsedHints.hostnames],
          };
          const redactedParsed = redactValueRecursive(parsed, nestedContext, false, false);
          next[key] = JSON.stringify(redactedParsed);
        } else {
          next[key] = redactWebCodexText(child, context);
        }
      } else {
        next[key] = redactValueRecursive(child, context, false, false);
      }
    }
    return next;
  });

export const redactMcpResponsePayload = (
  payload: unknown,
  context: WebCodexRedactionContext,
  options?: { readonly isToolsList?: boolean },
): Schema.Json => {
  const hints = collectPayloadRedactionHints(payload);
  const enrichedContext: WebCodexRedactionContext = {
    ...context,
    mode: context.mode ?? "strict",
    projectRoots: [...(context.projectRoots ?? []), ...hints.projectRoots],
    knownHostnames: [...(context.knownHostnames ?? []), ...hints.hostnames],
  };
  const root = asJsonObject(payload);
  if (root === undefined) {
    return redactValueRecursive(payload, enrichedContext, false, false);
  }
  const result = asJsonObject(root.result);
  if (result !== undefined && Array.isArray(result.content)) {
    // Also harvest hints from any JSON-encoded content[].text so structuredContent & text share root folding.
    for (const item of result.content) {
      const obj = asJsonObject(item);
      if (typeof obj?.text === "string") {
        const parsed = tryParseJsonContainer(obj.text);
        if (parsed !== undefined) {
          const itemHints = collectPayloadRedactionHints(parsed);
          (enrichedContext.projectRoots as string[]).push(...itemHints.projectRoots);
          (enrichedContext.knownHostnames as string[]).push(...itemHints.hostnames);
        }
      }
    }
    const redactedResult: Record<string, Schema.Json> = {};
    for (const [key, child] of Object.entries(result)) {
      if (
        enrichedContext.token !== undefined &&
        enrichedContext.token.length > 0 &&
        key.includes(enrichedContext.token)
      ) {
        continue;
      }
      if (isPrivateEnvironmentKey(key, enrichedContext.stripScopeMetadata ?? false)) {
        continue;
      }
      if (key === "content" && Array.isArray(child)) {
        redactedResult[key] = redactContentItems(child, enrichedContext);
      } else {
        redactedResult[key] = redactValueRecursive(
          child,
          enrichedContext,
          options?.isToolsList ?? false,
          false,
        );
      }
    }
    const nextRoot: Record<string, Schema.Json> = {};
    for (const [key, child] of Object.entries(root)) {
      nextRoot[key] =
        key === "result"
          ? redactedResult
          : redactValueRecursive(child, enrichedContext, false, false);
    }
    return nextRoot;
  }
  return redactValueRecursive(payload, enrichedContext, options?.isToolsList ?? false, false);
};

const redactValueRecursive = (
  value: unknown,
  context: WebCodexRedactionContext,
  preserveSchemaPropertyKeys: boolean,
  insidePropertiesMap: boolean,
): Schema.Json => {
  if (typeof value === "string") {
    return redactWebCodexText(value, context);
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactValueRecursive(item, context, preserveSchemaPropertyKeys, false),
    );
  }
  const obj = asJsonObject(value);
  if (obj === undefined) return null;
  const includeScopeMetadata = context.stripScopeMetadata ?? false;
  const next: Record<string, Schema.Json> = {};
  for (const [key, child] of Object.entries(obj)) {
    if (context.token !== undefined && context.token.length > 0 && key.includes(context.token)) {
      continue;
    }
    if (!insidePropertiesMap && isPrivateEnvironmentKey(key, includeScopeMetadata)) {
      continue;
    }
    const nextInsideSchema =
      insidePropertiesMap ||
      (preserveSchemaPropertyKeys && (key === "inputSchema" || key === "outputSchema"));
    next[key] = redactValueRecursive(child, context, preserveSchemaPropertyKeys, nextInsideSchema);
  }
  return next;
};
