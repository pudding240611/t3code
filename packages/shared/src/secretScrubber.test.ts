import { describe, expect, it } from "@effect/vitest";

import {
  isSensitiveHeaderAttribute,
  REDACTED_SECRET,
  scrubSecrets,
  scrubUrlQuerySecrets,
} from "./secretScrubber.ts";

describe("secretScrubber", () => {
  it("redacts common API, GitHub, Slack, AWS, JWT, and Bearer tokens", () => {
    const openaiKey = "sk-proj-" + "abc123DEF456ghi789JKL012mno345";
    const anthropicKey = "sk-ant-" + "api03-abcdefghijklmnop1234567890";
    const stripeKey = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWx"].join("_");
    const githubPat = "ghp_" + "1234567890abcdefABCDEF1234567890abcd";
    const githubOauth = "gho_" + "1234567890abcdefABCDEF1234567890abcd";
    const githubServer = "ghs_" + "1234567890abcdefABCDEF1234567890abcd";
    const githubFine = "github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz123456";
    const slackBot = "xoxb-" + "123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx";
    const slackUser = "xoxp-" + "123456789012-1234567890123-987654321098-abcdef123456";
    const awsAccessKey = "AKIA" + "IOSFODNN7EXAMPLE";
    const awsSecretKey = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const jwt =
      "eyJ" +
      "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const bearerOpaque = "opaque_session_token_987654321";

    const input = [
      `openai=${openaiKey}`,
      `anthropic=${anthropicKey}`,
      `stripe=${stripeKey}`,
      `ghp=${githubPat}`,
      `gho=${githubOauth}`,
      `ghs=${githubServer}`,
      `pat=${githubFine}`,
      `slackBot=${slackBot}`,
      `slackUser=${slackUser}`,
      `AWS_ACCESS_KEY_ID=${awsAccessKey}`,
      `AWS_SECRET_ACCESS_KEY=${awsSecretKey}`,
      `jwt=${jwt}`,
      `header=Bearer ${bearerOpaque}`,
    ].join("\n");

    const scrubbed = scrubSecrets(input);

    for (const secret of [
      openaiKey,
      anthropicKey,
      stripeKey,
      githubPat,
      githubOauth,
      githubServer,
      githubFine,
      slackBot,
      slackUser,
      awsAccessKey,
      awsSecretKey,
      jwt,
      bearerOpaque,
    ]) {
      expect(scrubbed).not.toContain(secret);
    }

    expect(scrubbed).toContain(`openai=${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`AWS_ACCESS_KEY_ID=${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`AWS_SECRET_ACCESS_KEY=${REDACTED_SECRET}`);
    expect(scrubbed).toContain(`header=Bearer ${REDACTED_SECRET}`);
    expect(scrubSecrets(scrubbed)).toBe(scrubbed);
  });

  it("redacts PEM private key blocks and standalone BEGIN PRIVATE KEY markers", () => {
    const rawPem = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw",
      "b9u8l2k3j4h5g6f7d8s9a0p1o2i3u4y5t6r7e8w9q0==",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");

    expect(scrubSecrets(rawPem)).toBe(`before\n${REDACTED_SECRET}\nafter`);

    const jsonPem = JSON.stringify({ key: rawPem });
    const scrubbedJsonPem = scrubSecrets(jsonPem);
    expect(scrubbedJsonPem).not.toContain("MIIEowIBAAKCAQEA");
    expect(scrubbedJsonPem).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(JSON.parse(scrubbedJsonPem)).toEqual({ key: `before\n${REDACTED_SECRET}\nafter` });

    const standalone = "detected -----BEGIN OPENSSH PRIVATE KEY----- in buffer";
    expect(scrubSecrets(standalone)).toBe(`detected ${REDACTED_SECRET} in buffer`);

    const truncated =
      "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIP5s7x9k2m4n6p8q0r2t4v6x8z0b2d4f6h8j0l2n4p6r\nstill-truncated";
    const scrubbedTruncated = scrubSecrets(truncated);
    expect(scrubbedTruncated).not.toContain("BEGIN EC PRIVATE KEY");
    expect(scrubbedTruncated).not.toContain("MHcCAQEEIP5s7x9k2m4n");
    expect(scrubbedTruncated).toContain("still-truncated");
  });

  it("redacts secret-bearing URL query parameters and userinfo while keeping safe params", () => {
    const url =
      "https://alice:hunter2@api.example.com/v1/cb?token=tok123&access_token=acc456&key=k789&sig=s012&code=c345&password=p678&clientSurface=web&page=2";
    const scrubbed = scrubSecrets(url);

    expect(scrubbed).toBe(
      `https://alice:${REDACTED_SECRET}@api.example.com/v1/cb?token=${REDACTED_SECRET}&access_token=${REDACTED_SECRET}&key=${REDACTED_SECRET}&sig=${REDACTED_SECRET}&code=${REDACTED_SECRET}&password=${REDACTED_SECRET}&clientSurface=web&page=2`,
    );
    expect(scrubSecrets(scrubbed)).toBe(scrubbed);

    const bareQuery = "access_token=abc123&clientSurface=web&sig=xyz987";
    expect(scrubUrlQuerySecrets(bareQuery)).toBe(
      `access_token=${REDACTED_SECRET}&clientSurface=web&sig=${REDACTED_SECRET}`,
    );
    expect(scrubUrlQuerySecrets(scrubUrlQuerySecrets(bareQuery))).toBe(
      `access_token=${REDACTED_SECRET}&clientSurface=web&sig=${REDACTED_SECRET}`,
    );
  });

  it("redacts sensitive header values in raw text, curl commands, JSON, and OTel arrays", () => {
    const rawHeaders = [
      "GET /api HTTP/1.1",
      "Host: example.com",
      "Authorization: Basic dXNlcjpwYXNz",
      "Cookie: session=secret-cookie-1; theme=dark",
      "CF-Access-Client-Secret: cf-secret-999",
      "Content-Type: application/json",
    ].join("\n");

    const scrubbedRaw = scrubSecrets(rawHeaders);
    expect(scrubbedRaw).toContain(`Authorization: ${REDACTED_SECRET}`);
    expect(scrubbedRaw).toContain(`Cookie: ${REDACTED_SECRET}`);
    expect(scrubbedRaw).toContain(`CF-Access-Client-Secret: ${REDACTED_SECRET}`);
    expect(scrubbedRaw).toContain("Content-Type: application/json");
    expect(scrubbedRaw).not.toContain("dXNlcjpwYXNz");
    expect(scrubbedRaw).not.toContain("secret-cookie-1");
    expect(scrubbedRaw).not.toContain("cf-secret-999");

    const jsonRecord = JSON.stringify({
      headers: {
        Authorization: "Bearer super-secret-value-123",
        Cookie: "sid=cookie-val-456",
        "CF-Access-Client-Secret": "cf-client-secret-789",
        "Content-Type": "application/json",
      },
      attributes: {
        "http.request.header.authorization": ["Basic abcdef123456"],
        "http.request.header.cookie": ["sid=otel-cookie-1"],
      },
      nestedJson: JSON.stringify({
        authorization: "Basic nested-secret-1",
        awsSecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      }),
      curl: 'curl -H "CF-Access-Client-Secret: curl-secret-val" https://example.com',
    });

    const scrubbedJson = scrubSecrets(jsonRecord);
    const parsed = JSON.parse(scrubbedJson) as {
      headers: Record<string, string>;
      attributes: Record<string, string[]>;
      nestedJson: string;
      curl: string;
    };

    expect(parsed.headers).toEqual({
      Authorization: REDACTED_SECRET,
      Cookie: REDACTED_SECRET,
      "CF-Access-Client-Secret": REDACTED_SECRET,
      "Content-Type": "application/json",
    });
    expect(parsed.attributes).toEqual({
      "http.request.header.authorization": [REDACTED_SECRET],
      "http.request.header.cookie": [REDACTED_SECRET],
    });
    expect(JSON.parse(parsed.nestedJson)).toEqual({
      authorization: REDACTED_SECRET,
      awsSecretAccessKey: REDACTED_SECRET,
    });
    expect(parsed.curl).toBe(
      `curl -H "CF-Access-Client-Secret: ${REDACTED_SECRET}" https://example.com`,
    );

    expect(isSensitiveHeaderAttribute("http.request.header.authorization")).toBe(true);
    expect(isSensitiveHeaderAttribute("http.request.header.cf-access-client-secret")).toBe(true);
    expect(isSensitiveHeaderAttribute("http.request.header.cookie")).toBe(true);
    expect(isSensitiveHeaderAttribute("http.request.header.user-agent")).toBe(false);
  });

  it("preserves ordinary hashes, UUIDs, git SHAs, and benign identifiers", () => {
    const uuid = "9db3ea44-556b-4f2f-a0e0-4c0e21b64be0";
    const gitShaFull = "e750cdb251ae38dda5aca09518de5b1234567890";
    const gitShaShort = "e750cdb251";
    const sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const md5 = "d41d8cd98f00b204e9800998ecf8427e";
    const benign = [
      `threadId=${uuid}`,
      `commit=${gitShaFull}`,
      `short=${gitShaShort}`,
      `sha256=${sha256}`,
      `md5=${md5}`,
      "id=task-12345678901234567890",
      "disk-abcdef1234567890123456",
      "exit code=0 && status=ok",
      'const key = "primary";',
      "Uses Bearer authentication for API calls",
      "https://example.com/search?q=hello&page=2&limit=50&sort=desc",
    ].join("\n");

    expect(scrubSecrets(benign)).toBe(benign);
  });

  it("handles large adversarial strings linearly without backtracking", () => {
    const chunk = [
      "-----BEGIN RSA PRIVATE KEY----- not-actually-ended ",
      "Authorization: ",
      "eyJ".repeat(20),
      "sk-short ",
      "a".repeat(1024),
      "\n",
    ].join("");
    const large = chunk.repeat(256);

    const result = scrubSecrets(large);

    expect(result.length).toBeGreaterThan(0);
    expect(result).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(result).toContain(REDACTED_SECRET);
  });
});
