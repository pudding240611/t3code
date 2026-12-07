export const REDACTED_SECRET = "[redacted-secret]";

const ALREADY_REDACTED = new Set([REDACTED_SECRET, "<redacted>"]);

const SENSITIVE_HEADER_NAMES = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "cf-access-client-secret",
  "cf-access-jwt-assertion",
  "x-api-key",
  "x-auth-token",
  "x-session-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
] as const;

const SENSITIVE_HEADER_SET = new Set<string>(SENSITIVE_HEADER_NAMES);
const SENSITIVE_HEADER_GROUP = SENSITIVE_HEADER_NAMES.join("|");

const OTEL_HEADER_PREFIXES = ["http.request.header.", "http.response.header."] as const;

export function isSensitiveHeaderAttribute(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_HEADER_SET.has(lower)) return true;
  for (const prefix of OTEL_HEADER_PREFIXES) {
    if (lower.startsWith(prefix) && SENSITIVE_HEADER_SET.has(lower.slice(prefix.length))) {
      return true;
    }
  }
  return false;
}

const SECRET_QUERY_PARAM_GROUP = [
  "access_token",
  "refresh_token",
  "id_token",
  "auth_token",
  "session_token",
  "api_token",
  "private_token",
  "csrf_token",
  "token",
  "api_key",
  "apikey",
  "x-api-key",
  "access_key",
  "secret_key",
  "client_key",
  "key",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "x-goog-signature",
  "x-goog-credential",
  "signature",
  "sig",
  "auth_code",
  "code",
  "password",
  "passwd",
  "pwd",
  "client_secret",
  "api_secret",
  "secret",
  "session_id",
  "session",
  "sid",
  "auth",
  "wsTicket",
  "dpop",
].join("|");

const PEM_BEGIN_RE = /-----BEGIN (?:[A-Z0-9]+ ){0,6}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END_RE = /-----END (?:[A-Z0-9]+ ){0,6}PRIVATE KEY(?: BLOCK)?-----/;
const PEM_BODY_CHARS_RE = /^[A-Za-z0-9+/=\s\\rn:,-]+$/;
const PEM_MAX_BLOCK_CHARS = 64 * 1024;

// Linear scan so arbitrarily long or malformed PEM text cannot backtrack.
function scrubPemPrivateKeys(text: string): string {
  if (!text.includes("PRIVATE KEY")) return text;

  PEM_BEGIN_RE.lastIndex = 0;
  let result = "";
  let cursor = 0;

  for (;;) {
    const match = PEM_BEGIN_RE.exec(text);
    if (match === null) break;

    const start = match.index;
    const afterBegin = start + match[0].length;
    if (start < cursor) continue;

    let end = afterBegin;
    const endMarkerStart = text.indexOf("-----END ", afterBegin);
    if (endMarkerStart !== -1 && endMarkerStart - afterBegin <= PEM_MAX_BLOCK_CHARS) {
      const endTail = text.slice(endMarkerStart, endMarkerStart + 96);
      const endMatch = PEM_END_RE.exec(endTail);
      if (endMatch !== null) {
        const body = text.slice(afterBegin, endMarkerStart);
        if (body.length === 0 || PEM_BODY_CHARS_RE.test(body)) {
          end = endMarkerStart + endMatch[0].length;
        }
      }
    }

    if (end === afterBegin) {
      // Truncated PEM block without an END marker: consume trailing base64 lines if present.
      const trailing = consumeTruncatedPemBody(text, afterBegin);
      if (trailing > afterBegin) {
        end = trailing;
      }
    }

    result += text.slice(cursor, start) + REDACTED_SECRET;
    cursor = end;
    PEM_BEGIN_RE.lastIndex = end;
  }

  return cursor === 0 ? text : result + text.slice(cursor);
}

function consumeTruncatedPemBody(text: string, from: number): number {
  let index = from;
  const limit = Math.min(text.length, from + PEM_MAX_BLOCK_CHARS);

  while (index < limit) {
    let lineStart = index;
    if (text.startsWith("\\r\\n", lineStart)) lineStart += 4;
    else if (text.startsWith("\\n", lineStart) || text.startsWith("\\r", lineStart)) lineStart += 2;
    else if (text.startsWith("\r\n", lineStart)) lineStart += 2;
    else if (text[lineStart] === "\n" || text[lineStart] === "\r") lineStart += 1;
    else break;

    let lineEnd = lineStart;
    while (lineEnd < limit) {
      const ch = text[lineEnd]!;
      if (ch === "\r" || ch === "\n" || ch === '"' || ch === "'") break;
      if (
        ch === "\\" &&
        (text[lineEnd + 1] === "n" || text[lineEnd + 1] === "r" || text[lineEnd + 1] === '"')
      ) {
        break;
      }
      lineEnd += 1;
    }

    const line = text.slice(lineStart, lineEnd);
    if (line.length < 16 || !/^[A-Za-z0-9+/=]+$/.test(line)) break;
    index = lineEnd;
  }

  return index;
}

const JSON_HEADER_STRING_RE = new RegExp(
  `("(?:(?:http\\.(?:request|response)\\.header\\.)?(?:${SENSITIVE_HEADER_GROUP}))"[ \\t]*:[ \\t]*)"((?:[^"\\\\]|\\\\.)*)"`,
  "gi",
);

const JSON_HEADER_ARRAY_RE = new RegExp(
  `("(?:(?:http\\.(?:request|response)\\.header\\.)?(?:${SENSITIVE_HEADER_GROUP}))"[ \\t]*:[ \\t]*\\[)([^\\]]*)(\\])`,
  "gi",
);

const JSON_STRING_LITERAL_RE = /"((?:[^"\\]|\\.)*)"/g;

const ESCAPED_JSON_HEADER_STRING_RE = new RegExp(
  `(\\\\"(?:(?:http\\.(?:request|response)\\.header\\.)?(?:${SENSITIVE_HEADER_GROUP}))\\\\"[ \\t]*:[ \\t]*\\\\")((?:[^"\\\\]|\\\\\\\\|\\\\(?![\\\\"]))*)(\\\\")`,
  "gi",
);

const RAW_HEADER_LINE_RE = new RegExp(
  `(?<=^|[\\r\\n'"]|\\\\n|\\\\r|\\\\")((?:${SENSITIVE_HEADER_GROUP}))([ \\t]*:[ \\t]*)((?:[^"'\\r\\n\\\\]|\\\\(?![rn"\\\\]))+)`,
  "gi",
);

const URL_QUERY_VALUE_PATTERN = `(?:\\[redacted-secret\\]|<redacted>|[^&#"'\\s\\\\<>}\\])]+)`;

const URL_QUERY_SECRET_RE = new RegExp(
  `((?:(?<!&)[?&]|&amp;|\\\\u0026)(?:${SECRET_QUERY_PARAM_GROUP})=)(${URL_QUERY_VALUE_PATTERN})`,
  "gi",
);

const BARE_QUERY_SECRET_RE = new RegExp(
  `((?:^|(?<!&)[?&]|&amp;|\\\\u0026)(?:${SECRET_QUERY_PARAM_GROUP})=)(${URL_QUERY_VALUE_PATTERN})`,
  "gi",
);

const URL_USERINFO_SECRET_RE = /((?:https?|wss?):\/\/[^/@"'\s\\:]+:)([^/@"'\s\\]+)(@)/gi;

const BEARER_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(Bearer[ \t]+)(?!(?:token|auth|authentication|authorization|credentials|scheme|header)\b)([A-Za-z0-9._~+/=-]{8,})/g;

const KNOWN_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:sk-(?:proj-|svcacct-|admin-|ant-(?:api\d+-)?)?[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bpasr]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g;

const AWS_SECRET_KEY_JSON_RE =
  /("(?:aws[_-]?secret(?:[_-]?access)?[_-]?key|awsSecretAccessKey|secret[_-]?access[_-]?key|secretAccessKey)"[ \t]*:[ \t]*)"([A-Za-z0-9/+=_-]{20,80})"/gi;

const AWS_SECRET_KEY_ESCAPED_JSON_RE =
  /(\\"(?:aws[_-]?secret(?:[_-]?access)?[_-]?key|awsSecretAccessKey|secret[_-]?access[_-]?key|secretAccessKey)\\"[ \t]*:[ \t]*\\")([A-Za-z0-9/+=_-]{20,80})(\\")/gi;

const AWS_SECRET_KEY_ASSIGN_RE =
  /(?<![A-Za-z0-9_-])((?:aws[_-]?secret(?:[_-]?access)?[_-]?key|awsSecretAccessKey|secret[_-]?access[_-]?key|secretAccessKey)[ \t]*[:=][ \t]*['"]?)([A-Za-z0-9/+=_-]{20,80})(?=['"]?(?:[^A-Za-z0-9/+=_-]|$))/gi;

const JWT_RE =
  /(?<![A-Za-z0-9_.-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;

function shouldSkipValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length === 0 || ALREADY_REDACTED.has(trimmed);
}

function scrubQueryParams(text: string, regex: RegExp): string {
  return text.replace(regex, (full, prefix: string, value: string) =>
    shouldSkipValue(value) ? full : `${prefix}${REDACTED_SECRET}`,
  );
}

export function scrubUrlQuerySecrets(query: string): string {
  return scrubSecrets(scrubQueryParams(query, BARE_QUERY_SECRET_RE));
}

export function scrubSecrets(text: string): string {
  if (text.length === 0) return text;

  let result = scrubPemPrivateKeys(text);

  result = result.replace(JSON_HEADER_STRING_RE, (full, prefix: string, value: string) =>
    shouldSkipValue(value) ? full : `${prefix}"${REDACTED_SECRET}"`,
  );

  result = result.replace(
    JSON_HEADER_ARRAY_RE,
    (_full, prefix: string, items: string, suffix: string) => {
      const scrubbedItems = items.replace(JSON_STRING_LITERAL_RE, (itemFull, value: string) =>
        shouldSkipValue(value) ? itemFull : `"${REDACTED_SECRET}"`,
      );
      return `${prefix}${scrubbedItems}${suffix}`;
    },
  );

  result = result.replace(
    ESCAPED_JSON_HEADER_STRING_RE,
    (full, prefix: string, value: string, suffix: string) =>
      shouldSkipValue(value) ? full : `${prefix}${REDACTED_SECRET}${suffix}`,
  );

  result = result.replace(
    RAW_HEADER_LINE_RE,
    (full, name: string, separator: string, value: string) =>
      shouldSkipValue(value) ? full : `${name}${separator}${REDACTED_SECRET}`,
  );

  result = scrubQueryParams(result, URL_QUERY_SECRET_RE);

  result = result.replace(
    URL_USERINFO_SECRET_RE,
    (full, prefix: string, password: string, at: string) =>
      shouldSkipValue(password) ? full : `${prefix}${REDACTED_SECRET}${at}`,
  );

  result = result.replace(AWS_SECRET_KEY_JSON_RE, (full, prefix: string, value: string) =>
    shouldSkipValue(value) ? full : `${prefix}"${REDACTED_SECRET}"`,
  );

  result = result.replace(
    AWS_SECRET_KEY_ESCAPED_JSON_RE,
    (full, prefix: string, value: string, suffix: string) =>
      shouldSkipValue(value) ? full : `${prefix}${REDACTED_SECRET}${suffix}`,
  );

  result = result.replace(AWS_SECRET_KEY_ASSIGN_RE, (full, prefix: string, value: string) =>
    shouldSkipValue(value) ? full : `${prefix}${REDACTED_SECRET}`,
  );

  result = result.replace(
    BEARER_TOKEN_RE,
    (_full, prefix: string) => `${prefix}${REDACTED_SECRET}`,
  );
  result = result.replace(KNOWN_TOKEN_RE, REDACTED_SECRET);
  result = result.replace(JWT_RE, REDACTED_SECRET);

  return result;
}
