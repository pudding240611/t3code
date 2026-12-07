// @effect-diagnostics nodeBuiltinImport:off - decrypts probe output before it reaches any model-facing path.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { isObject as isRecord } from "effect/Predicate";

export const IDENTITY_PROBE_ID = "t3-proxy-runner-identity";
const PROBE_PREFIX = "t3-webcodex-identity";
const ENCRYPTED_PROBE_PREFIX = "t3-webcodex-identity-encrypted";
const REFRESH_MS = 10 * 60_000;
const RETRY_MS = 30_000;

const probeScript = `emit() {
  [ -n "$2" ] && printf '${PROBE_PREFIX}\\t%s\\t%s\\n' "$1" "$2"
}
{
  emit host "$(hostname)"
  emit host "$(hostname -s)"
  emit host "$(hostname -f)"
  emit user "$(id -un)"
  emit host-path "$HOME"
  emit git-name "$(git config --global --get user.name)"
  emit email "$(git config --global --get user.email)"
  emit git-name "$(git config --get user.name)"
  emit email "$(git config --get user.email)"
  git log -200 --format='%an%x09%ae' 2>/dev/null | sort -u | head -20 | while IFS="$(printf '\\t')" read -r name email; do
    emit git-name "$name"
    emit email "$email"
  done
  emit locale "$LANG"
  emit locale "$(printf '%s' "$LANG" | cut -d. -f1)"
  emit timezone "$TZ"
  emit timezone "$(date '+%Z')"
  emit timezone "$(readlink /etc/localtime | sed 's|.*/zoneinfo/||')"
  case "$(uname -s)" in
    Darwin)
      emit host "$(scutil --get HostName)"
      local_host="$(scutil --get LocalHostName)"
      emit host "$local_host"
      [ -n "$local_host" ] && emit host "$local_host.local"
      ioreg -rd1 -c IOPlatformExpertDevice | awk -F '"' '
        $2 == "IOPlatformSerialNumber" {print "${PROBE_PREFIX}\\tserial\\t" $4}
        $2 == "IOPlatformUUID" {print "${PROBE_PREFIX}\\tplatform-uuid\\t" $4}
      '
      emit model "$(sysctl -n hw.model)"
      emit chip "$(sysctl -n machdep.cpu.brand_string)"
      emit build "$(sw_vers -buildVersion)"
      ;;
    Linux)
      emit machine-id "$(cat /etc/machine-id)"
      emit timezone "$(cat /etc/timezone)"
      for address in $(hostname -I); do emit ip "$address"; done
      for interface in /sys/class/net/*; do
        [ "$interface" = /sys/class/net/lo ] || emit mac "$(cat "$interface/address")"
      done
      ip -o address show | awk '$2 != "lo" && ($3 == "inet" || $3 == "inet6") {
        split($4, address, "/"); print "${PROBE_PREFIX}\\tip\\t" address[1]
        for (i = 5; i < NF; i++) if ($i == "brd") print "${PROBE_PREFIX}\\tip\\t" $(i + 1)
      }'
      ;;
  esac
  ifconfig -a | awk '
    /^[^[:space:]]/ {loopback = ($1 ~ /^lo[0-9]*:?$/)}
    !loopback && ($1 == "inet" || $1 == "inet6") {
      sub(/^addr:/, "", $2); sub(/%.*/, "", $2); print "${PROBE_PREFIX}\\tip\\t" $2
      for (i = 3; i < NF; i++) if ($i == "broadcast") print "${PROBE_PREFIX}\\tip\\t" $(i + 1)
      for (i = 3; i <= NF; i++) if ($i ~ /^Bcast:/) { sub(/^Bcast:/, "", $i); print "${PROBE_PREFIX}\\tip\\t" $i }
    }
    !loopback && ($1 == "ether" || $1 == "hwaddr") {print "${PROBE_PREFIX}\\tmac\\t" $2}
  '
}`;

const makeProbe = () => {
  // Only the public key crosses MCP because the upstream server can retain raw tool payloads.
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = publicKey.export({ format: "pem", type: "spki" }).toString().trimEnd();
  // macOS /bin/sh (bash 3.2) misparses `case` inside `$(...)`, so the probe is a top-level function.
  const encryptOutput = `
probe() {
${probeScript}
}
key="$(openssl rand -hex 32)" || exit 0
iv="$(openssl rand -hex 16)" || exit 0
wrapped="$(printf '%s%s' "$key" "$iv" | openssl pkeyutl -encrypt -pubin -inkey /dev/fd/3 -pkeyopt rsa_padding_mode:oaep 3<<'WEBCODEX_PROBE_PUBLIC_KEY' | openssl base64 -A
${pem}
WEBCODEX_PROBE_PUBLIC_KEY
)"
[ -n "$wrapped" ] || exit 0
ciphertext="$(probe | sort -u | { gzip -c 2>/dev/null || cat; } | openssl enc -aes-256-cbc -K "$key" -iv "$iv" -a -A)" || exit 0
printf '${ENCRYPTED_PROBE_PREFIX}\\t%s\\t%s\\n' "$wrapped" "$ciphertext"`;
  return {
    command: `sh -c '${encryptOutput.replaceAll("'", "'\\''")}' 2>/dev/null`,
    decrypt: (wrapped: string, ciphertext: string) => {
      const keyMaterial = NodeCrypto.privateDecrypt(
        privateKey,
        Buffer.from(wrapped, "base64"),
      ).toString("ascii");
      if (!/^[0-9a-f]{96}$/.test(keyMaterial)) return "";
      const decipher = NodeCrypto.createDecipheriv(
        "aes-256-cbc",
        Buffer.from(keyMaterial.slice(0, 64), "hex"),
        Buffer.from(keyMaterial.slice(64), "hex"),
      );
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(ciphertext, "base64")),
        decipher.final(),
      ]);
      // Gzip keeps the single output line short; runners with many interfaces (macOS) overflow stdout tails.
      const isGzip = plaintext[0] === 0x1f && plaintext[1] === 0x8b;
      return (
        isGzip ? NodeZlib.gunzipSync(plaintext, { maxOutputLength: 1 << 20 }) : plaintext
      ).toString("utf8");
    },
  };
};

let probe: ReturnType<typeof makeProbe> | undefined;
export const getIdentityProbeCommand = (): string => (probe ??= makeProbe()).command;

const PLACEHOLDERS = {
  host: "[redacted-host]",
  user: "[redacted-user]",
  "host-path": "[redacted-host-path]",
  "git-name": "[redacted-git-name]",
  email: "[redacted-email]",
  serial: "[redacted-serial]",
  "platform-uuid": "[redacted-platform-uuid]",
  model: "[redacted-model]",
  chip: "[redacted-chip]",
  build: "[redacted-build]",
  "machine-id": "[redacted-machine-id]",
  ip: "[redacted-ip]",
  mac: "[redacted-mac]",
  locale: "[redacted-locale]",
  timezone: "[redacted-timezone]",
  private: "[redacted-private]",
} as const;

type IdentityKind = keyof typeof PLACEHOLDERS;
type IdentityEntry = readonly [IdentityKind, string];
export type RedactWebCodexIdentity = ((text: string) => string) & {
  // False until the runner probe has produced identifiers; legacy pattern redaction stays on until then.
  readonly probed: boolean;
};

const GENERIC_IDENTITIES = new Set([
  "root",
  "admin",
  "user",
  "users",
  "localhost",
  "localhost.localdomain",
  "staff",
  "wheel",
  "runner",
  "node",
  "app",
  "dev",
  "guest",
  "shared",
  "public",
  "default",
  "system",
  "daemon",
  "nobody",
  "www",
  "ubuntu",
  "ec2-user",
  "workspace",
  "project",
  "home",
  "t3code",
  "codex",
  // Service accounts named after the product would otherwise rewrite tool descriptions.
  "webcodex",
  "utc",
  "etc/utc",
  "gmt",
  "posix",
  "0.0.0.0",
  "::",
  "00:00:00:00:00:00",
]);
const LOOPBACK_LITERAL = /^(?:127\.|::1$|0:0:0:0:0:0:0:1$)/i;

const collectProbeEntries = (payloads: ReadonlyArray<unknown>): IdentityEntry[] => {
  const text: string[] = [];
  for (const payload of payloads) {
    if (!isRecord(payload) || payload.id !== IDENTITY_PROBE_ID || !isRecord(payload.result))
      continue;
    const visit = (value: unknown, depth: number): void => {
      if (!isRecord(value) || depth > 3) return;
      for (const key of ["stdout", "stdout_tail", "output"] as const) {
        if (typeof value[key] === "string") text.push(value[key]);
      }
      visit(value.output, depth + 1);
    };
    visit(payload.result.structuredContent, 0);
    if (Array.isArray(payload.result.content)) {
      for (const block of payload.result.content) {
        if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
        try {
          visit(JSON.parse(block.text), 0);
        } catch {
          text.push(block.text);
        }
      }
    }
  }
  const entries: IdentityEntry[] = [];
  const seen = new Set<string>();
  for (const block of text) {
    const encrypted = block
      .split(/\r?\n/)
      .find((line) => line.startsWith(`${ENCRYPTED_PROBE_PREFIX}\t`));
    if (encrypted === undefined) continue;
    const [, wrapped, ciphertext] = encrypted.split("\t", 3);
    if (wrapped?.length !== 344 || ciphertext === undefined || ciphertext.length > 32_768) continue;
    let plaintext: string;
    try {
      plaintext = probe?.decrypt(wrapped, ciphertext) ?? "";
    } catch {
      continue;
    }
    for (const line of plaintext.split(/\r?\n/)) {
      if (!line.startsWith(`${PROBE_PREFIX}\t`)) continue;
      const kindEnd = line.indexOf("\t", PROBE_PREFIX.length + 1);
      const kind = line.slice(PROBE_PREFIX.length + 1, kindEnd);
      const raw = line.slice(kindEnd + 1);
      if (kindEnd < 0 || !Object.hasOwn(PLACEHOLDERS, kind)) continue;
      const value = raw.trim();
      if (value.length < 3 || value.length > 512 || GENERIC_IDENTITIES.has(value.toLowerCase()))
        continue;
      if (LOOPBACK_LITERAL.test(value)) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      entries.push([kind as IdentityKind, value]);
      if (entries.length >= 256) return entries;
    }
  }
  return entries;
};

const PROBE_OUTPUT_LINE = new RegExp(
  `^${PROBE_PREFIX}(?:-encrypted)?\\t[^\\r\\n]*(?:\\r?\\n|$)`,
  "gm",
);
const stripProbeOutput = (text: string) => text.replace(PROBE_OUTPUT_LINE, "");

export const compileWebCodexIdentity = (
  entries: ReadonlyArray<IdentityEntry>,
  privateTerms: ReadonlyArray<string> = [],
): RedactWebCodexIdentity => {
  const replacements = new Map<string, IdentityKind>();
  for (const [kind, value] of [
    ...entries,
    ...privateTerms.map((value): IdentityEntry => ["private", value.trim()]),
  ]) {
    if (value.length === 0 || value === "127.0.0.1" || value === "::1") continue;
    if (kind !== "private" && GENERIC_IDENTITIES.has(value.toLowerCase())) continue;
    const emailLocalPart =
      kind === "email" || kind === "private" ? /^([^@\s]+)@[^@\s]+$/.exec(value)?.[1] : undefined;
    const values =
      emailLocalPart !== undefined &&
      emailLocalPart.length >= 3 &&
      !GENERIC_IDENTITIES.has(emailLocalPart.toLowerCase())
        ? [value, emailLocalPart]
        : [value];
    if (kind === "ip" && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) values.push(`::ffff:${value}`);
    for (const literal of values) {
      for (const variant of [literal, encodeURIComponent(literal.toWellFormed())]) {
        const key = variant.toLowerCase();
        if (!replacements.has(key)) replacements.set(key, kind);
      }
    }
  }
  const probed = entries.length > 0;
  if (replacements.size === 0)
    return Object.assign((text: string) => stripProbeOutput(text), { probed });
  const token = "[\\p{L}\\p{N}_-]";
  const alternatives = [...replacements.keys()]
    .toSorted((a, b) => b.length - a.length)
    .map((value) => {
      const boundary =
        replacements.get(value) === "ip" && value.includes(":") ? "[\\p{L}\\p{N}_:-]" : token;
      return `(?<!${boundary})(?<!${token}\\.)${RegExp.escape(value)}(?!${boundary}|\\.${token})`;
    });
  const pattern = new RegExp(`\\[redacted-(?:[a-z-]+)\\]|${alternatives.join("|")}`, "giu");
  return Object.assign(
    (text: string) =>
      stripProbeOutput(text).replace(pattern, (match) => {
        const kind = replacements.get(match.toLowerCase());
        return kind === undefined ? match : PLACEHOLDERS[kind];
      }),
    { probed },
  );
};

export interface WebCodexIdentityCache {
  entries: ReadonlyArray<IdentityEntry>;
  expiresAt: number;
  inFlight?: Deferred.Deferred<void>;
}

export const refreshWebCodexIdentity = Effect.fnUntraced(function* (
  cache: WebCodexIdentityCache,
  probe: Effect.Effect<ReadonlyArray<unknown>>,
) {
  const now = yield* Clock.currentTimeMillis;
  if (cache.inFlight !== undefined) return;
  if (cache.expiresAt > now) return;
  const pending = yield* Deferred.make<void>();
  cache.inFlight = pending;
  yield* Effect.gen(function* () {
    const entries = collectProbeEntries(yield* probe);
    if (entries.length > 0) cache.entries = entries;
    cache.expiresAt =
      (yield* Clock.currentTimeMillis) + (entries.length > 0 ? REFRESH_MS : RETRY_MS);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        delete cache.inFlight;
      }).pipe(Effect.andThen(Deferred.succeed(pending, undefined))),
    ),
  );
});
