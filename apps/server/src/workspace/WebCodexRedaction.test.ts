import { describe, expect, it } from "vite-plus/test";
import { redactMcpResponsePayload } from "./WebCodexRedaction.ts";

describe("WebCodex structured redaction", () => {
  it("allows runner and job status values and scrubs an unfamiliar status string", () => {
    const payload = {
      runners: [
        {
          clientId: "runner-client-x",
          status: "online",
          connected: true,
          allowed_roots: ["/mnt/runner-secrets"],
          host_context: {
            hostname: "runner-host-x",
            username: "runner-user-x",
            ip: "192.0.2.7",
            home_path: "/mnt/private-scratch",
          },
          future_field: "runner-host-x runner-user-x runner-client-x",
        },
        { client_id: "other-client-x", status: "offline on runner-host-x" },
        { client_id: "minimal-client-x" },
      ],
      jobs: [{ job_id: "wc_job_1", status: "running", outcome: "failed", terminal: true }],
      unrecognized: { client_id: "public-plugin-client" },
    };
    expect(redactMcpResponsePayload(payload, {})).toEqual({
      runners: [
        {
          clientId: "[redacted-host]",
          status: "online",
          connected: true,
          host_context: {},
          future_field: "[redacted-host] [redacted-user] [redacted-host]",
        },
        { client_id: "[redacted-host]", status: "offline on [redacted-host]" },
        { client_id: "[redacted-host]" },
      ],
      jobs: [{ job_id: "wc_job_1", status: "running", outcome: "failed", terminal: true }],
      unrecognized: { client_id: "public-plugin-client" },
    });
  });

  it("keeps otherwise untouched JSON strings and strips ANSI before identifier matching", () => {
    const value = ' { "label": "only public settings" } ';
    expect(
      redactMcpResponsePayload(
        {
          value,
          runners: [{ client_id: "runner-client-x", status: "online" }],
          message: "running on runner-\u001b[31mclient-x\u001b[0m",
        },
        {},
      ),
    ).toEqual({
      value,
      runners: [{ client_id: "[redacted-host]", status: "online" }],
      message: "running on [redacted-host]",
    });
  });
});
