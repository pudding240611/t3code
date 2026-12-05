import { describe, expect, it } from "vite-plus/test";
import { collectMissingPromotedToolsFromPayload, shapeToolCatalog } from "./WebCodexToolCatalog.ts";

describe("WebCodex tool catalog", () => {
  it("remembers native tools while filtering the visible catalog and inspecting upstream env", () => {
    const catalog = shapeToolCatalog({
      result: {
        tools: [
          { name: "list_runners" },
          { name: "observe_browser" },
          {
            name: "new_command",
            inputSchema: {
              properties: { project: { type: "string" }, env: { type: ["null", "object"] } },
              required: ["project"],
            },
          },
        ],
      },
    });
    expect(catalog?.nativeNames).toEqual(
      new Set(["list_runners", "observe_browser", "new_command"]),
    );
    expect(catalog?.payload).toMatchObject({ result: { tools: [{ name: "new_command" }] } });
    expect(catalog?.payload).not.toHaveProperty("result.tools.0.inputSchema.required");
    expect(catalog?.meta.get("new_command")).toMatchObject({
      hasProjectParam: true,
      hasEnvParam: true,
    });
  });

  it("discovers promoted tools through the runtime gateway within trusted subpaths", () => {
    expect(
      collectMissingPromotedToolsFromPayload(
        {
          result: {
            tools: [
              { name: "call_runtime_tool" },
              { name: "read_tool_manifest" },
              { name: "stop_job" },
            ],
          },
        },
        ["src"],
      ),
    ).toEqual(["edit_project_files", "apply_patch"]);
  });
});
