import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleMcpRequest, MCP_TOOLS } from "../dist/mcp-server.js";
import { runCli } from "../dist/cli.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("MCP server handles initialize, tools/list, and tools/call cleanly", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("api.crossref.org/works/10.5555%2F3295222.3295349")) {
      return new Response(
        JSON.stringify({
          message: {
            DOI: "10.5555/3295222.3295349",
            title: ["Attention Is All You Need"],
            author: [{ given: "Ashish", family: "Vaswani" }],
            issued: { "date-parts": [[2017]] },
            "container-title": ["NeurIPS"],
          },
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
  };

  const init = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(init?.result?.serverInfo?.name, "bintex-verify");

  const list = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(list?.result?.tools?.length, MCP_TOOLS.length);

  const call = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "audit_reference",
      arguments: {
        reference:
          "Vaswani, A. (2017). Attention Is All You Need. NeurIPS. https://doi.org/10.5555/3295222.3295349",
      },
    },
  });
  assert.equal(call?.result?.structuredContent?.status, "verified");
  assert.equal(call?.result?.structuredContent?.matchedBy, "crossref");
});

test("CLI check returns exit code 2 when --fail-on-major or --fail-on-orphan trips", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stdout.write.bind(process.stdout);
  let captured = "";
  process.stdout.write = (chunk) => {
    captured += String(chunk);
    return true;
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalWrite;
  });

  globalThis.fetch = async () =>
    new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });

  const samplePath = path.join(__dirname, "../examples/sample-manuscript.md");
  const code = await runCli(["check", samplePath, "--markdown", "--fail-on-major", "--no-exa"]);
  assert.equal(code, 2);
  assert.ok(captured.includes("## bintex-verify Report"));
  assert.ok(captured.includes("Orphan citations"));
});
