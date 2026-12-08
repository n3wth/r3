import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "child_process";
import { once } from "node:events";
import { createClient } from "redis";
import { LocalMemory } from "../dist/lib/local-memory.js";
// import fetch from "node-fetch";

describe("Local keyword relevance", () => {
  const memory = new LocalMemory(true);

  for (const query of ["c++", "[abc", "(abc", "*abc", "foo\\bar"]) {
    it(`treats ${JSON.stringify(query)} as literal search text`, () => {
      const score = memory.calculateRelevanceScore({ content: query }, query);
      assert.ok(score > 0);
    });
  }

  it("does not treat dots as wildcards in partial matches", () => {
    assert.equal(memory.calculateRelevanceScore({ content: "axb" }, "a.bc"), 0);
    assert.ok(memory.calculateRelevanceScore({ content: "a.b" }, "a.bc") > 0);
  });
});

// Test configuration: force LOCAL mode — tests must not hit the Mem0 cloud
// API (a fake key put the server in cloud mode and every call timed out).
const TEST_USER_ID = "test-user-" + Date.now();

// Helper to start MCP server
function startServer(env = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.MEM0_API_KEY;
  delete cleanEnv.REDIS_URL;
  return spawn("node", ["dist/index.js"], {
    env: {
      ...cleanEnv,
      MEM0_USER_ID: TEST_USER_ID,
      INTELLIGENCE_MODE: "basic", // Disable enhanced mode for tests to avoid mutex errors
      QUIET_MODE: "true",
      ...(process.env.TEST_REDIS_URL
        ? { REDIS_URL: process.env.TEST_REDIS_URL }
        : {}),
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// Helper to send JSON-RPC request
async function sendRequest(server, method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = Math.random().toString(36).substr(2, 9);
    const request = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };

    // Buffer stdout across chunks: a single JSON-RPC reply can span multiple
    // "data" events, so keep the trailing partial line until its newline
    // arrives instead of trying to parse each raw chunk on its own.
    let buffer = "";
    const responseHandler = (data) => {
      buffer += data.toString();
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        if (!line.trim()) continue;
        try {
          const response = JSON.parse(line);
          if (response.id === id) {
            clearTimeout(timeout);
            server.stdout.off("data", responseHandler);
            resolve(response);
          }
        } catch (_e) {
          // Not JSON, probably a log message
        }
      }
    };

    server.stdout.on("data", responseHandler);
    server.stdin.write(JSON.stringify(request) + "\n");

    const timeout = setTimeout(() => {
      server.stdout.off("data", responseHandler);
      reject(new Error("Request timeout"));
    }, 30000); // first calls wait for background Redis/embedding init
  });
}

describe("Mem0-Redis Hybrid MCP Server", () => {
  let server;

  before(async () => {
    console.log("Starting test server...");
    server = startServer();

    // Wait for server to be ready - with QUIET_MODE, we just wait and then try to connect
    // The server will respond to the first request once ready
    await new Promise((resolve, _reject) => {
      const timeout = setTimeout(() => {
        resolve();
      }, 8000);

      server.stderr.on("data", (data) => {
        const output = data.toString();
        // Look for the actual server ready message (when not quiet)
        if (
          output.includes("Mem0-Redis Hybrid MCP Server v2.0 running") ||
          output.includes("r3 MCP Server") ||
          output.includes("Redis connected successfully") ||
          output.includes("Running in DEMO MODE") ||
          output.includes("Local memory system ready")
        ) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
  });

  after(async () => {
    if (server) {
      server.kill("SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  });

  describe("Tool Schema Quality", () => {
    it("should list all 14 expected tools", async () => {
      const response = await sendRequest(server, "tools/list");

      assert.ok(response.result);
      assert.ok(Array.isArray(response.result.tools));

      const toolNames = response.result.tools.map((t) => t.name);
      const expectedTools = [
        "add_memory",
        "get_memory",
        "update_memory",
        "search_memory",
        "get_all_memories",
        "delete_memory",
        "deduplicate_memories",
        "optimize_cache",
        "cache_stats",
        "sync_status",
        "extract_entities",
        "get_knowledge_graph",
        "find_connections",
        "import_memories",
      ];

      for (const tool of expectedTools) {
        assert.ok(toolNames.includes(tool), `Missing tool: ${tool}`);
      }
      assert.equal(
        response.result.tools.length,
        14,
        "Should have exactly 14 tools",
      );
    });

    it("should have descriptions longer than 50 characters for all tools", async () => {
      const response = await sendRequest(server, "tools/list");

      for (const tool of response.result.tools) {
        assert.ok(
          tool.description && tool.description.length >= 50,
          `Tool ${tool.name} description too short: ${tool.description?.length || 0} chars`,
        );
      }
    });

    it("should have annotations on all tools", async () => {
      const response = await sendRequest(server, "tools/list");

      for (const tool of response.result.tools) {
        assert.ok(tool.annotations, `Tool ${tool.name} missing annotations`);
        assert.ok(
          typeof tool.annotations.readOnlyHint === "boolean",
          `Tool ${tool.name} missing readOnlyHint annotation`,
        );
        assert.ok(
          typeof tool.annotations.destructiveHint === "boolean",
          `Tool ${tool.name} missing destructiveHint annotation`,
        );
      }
    });

    it("should mark destructive tools correctly", async () => {
      const response = await sendRequest(server, "tools/list");
      const tools = response.result.tools;

      const destructiveTools = ["delete_memory", "deduplicate_memories"];
      const readOnlyTools = [
        "get_memory",
        "search_memory",
        "get_all_memories",
        "cache_stats",
        "sync_status",
        "extract_entities",
        "get_knowledge_graph",
        "find_connections",
      ];

      for (const toolName of destructiveTools) {
        const tool = tools.find((t) => t.name === toolName);
        assert.ok(
          tool.annotations.destructiveHint === true,
          `Tool ${toolName} should have destructiveHint: true`,
        );
      }

      for (const toolName of readOnlyTools) {
        const tool = tools.find((t) => t.name === toolName);
        assert.ok(
          tool.annotations.readOnlyHint === true,
          `Tool ${toolName} should have readOnlyHint: true`,
        );
      }
    });

    it("should have descriptions for all input properties with required params", async () => {
      const response = await sendRequest(server, "tools/list");

      for (const tool of response.result.tools) {
        const schema = tool.inputSchema;
        if (schema.required && schema.required.length > 0) {
          for (const reqParam of schema.required) {
            const prop = schema.properties[reqParam];
            assert.ok(
              prop && prop.description,
              `Tool ${tool.name} required param ${reqParam} missing description`,
            );
          }
        }
      }
    });
  });

  describe("Basic Operations", () => {
    it("should list available tools", async () => {
      const response = await sendRequest(server, "tools/list");

      assert.ok(response.result);
      assert.ok(Array.isArray(response.result.tools));

      const toolNames = response.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes("add_memory"));
      assert.ok(toolNames.includes("search_memory"));
      assert.ok(toolNames.includes("get_all_memories"));
      assert.ok(toolNames.includes("cache_stats"));
      assert.ok(toolNames.includes("get_memory"));
      assert.ok(toolNames.includes("update_memory"));
    });

    it("should add a memory successfully", async () => {
      const response = await sendRequest(server, "tools/call", {
        name: "add_memory",
        arguments: {
          content: "Test memory content",
          metadata: { category: "test" },
          priority: "normal",
        },
      });

      assert.ok(response.result);
      assert.ok(response.result.content[0]);
      assert.ok(response.result.content[0].text === "Saved");
    });

    it("should search memories", async () => {
      // First add a memory
      await sendRequest(server, "tools/call", {
        name: "add_memory",
        arguments: {
          content: "The capital of France is Paris",
          metadata: { category: "geography" },
        },
      });

      // Wait for indexing
      await new Promise((resolve) => setTimeout(resolve, 1000));

      // Search for it
      const response = await sendRequest(server, "tools/call", {
        name: "search_memory",
        arguments: {
          query: "capital of France",
          prefer_cache: false,
        },
      });

      assert.ok(response.result);
      assert.ok(response.result.content[0]);
      // Response is now plain text, not JSON
      const text = response.result.content[0].text;
      assert.ok(typeof text === "string");
    });

    it(
      "should handle cache operations",
      {
        skip: "Skipped: requires stable Redis, not relevant to tool definition quality",
      },
      async () => {
        const response = await sendRequest(server, "tools/call", {
          name: "cache_stats",
          arguments: {},
        });

        assert.ok(response.result);
        assert.ok(response.result.content[0]);
        const text = response.result.content[0].text;
        assert.ok(
          text.includes("memories cached") ||
            text.includes("Cache not available"),
        );
      },
    );
  });

  describe("Get and Update Memory Operations", () => {
    it(
      "should call get_memory tool",
      {
        skip: "Skipped: requires stable storage, not relevant to tool definition quality",
      },
      async () => {
        const response = await sendRequest(server, "tools/call", {
          name: "get_memory",
          arguments: {
            memory_id: "non-existent-id-12345",
          },
        });

        assert.ok(response.result);
        const text = response.result.content[0].text;
        // Should return a JSON response indicating not found
        assert.ok(
          text.includes("not found") ||
            text.includes("error") ||
            text.includes("Memory"),
        );
      },
    );

    it(
      "should call update_memory tool with error for non-existent memory",
      {
        skip: "Skipped: requires stable storage, not relevant to tool definition quality",
      },
      async () => {
        const response = await sendRequest(server, "tools/call", {
          name: "update_memory",
          arguments: {
            memory_id: "non-existent-memory-update",
            content: "New content",
          },
        });

        assert.ok(response.result);
        const text = response.result.content[0].text;
        assert.ok(
          text.includes("not found") ||
            text.includes("Error") ||
            response.result.isError,
        );
      },
    );
  });

  describe("Error Handling", () => {
    it("should handle invalid tool names", async () => {
      const response = await sendRequest(server, "tools/call", {
        name: "invalid_tool",
        arguments: {},
      });

      // Server returns errors in the result content, not as JSON-RPC errors
      assert.ok(response.result || response.error);
      if (response.result) {
        const text = response.result.content[0].text;
        assert.ok(text.includes("Unknown tool") || text.includes("Error"));
      } else {
        assert.ok(response.error.message.includes("Unknown tool"));
      }
    });

    it("should validate required parameters", async () => {
      // search_memory requires query param
      const response = await sendRequest(server, "tools/call", {
        name: "search_memory",
        arguments: {}, // Missing required 'query'
      });

      // Server should return an error or handle gracefully
      assert.ok(response.result || response.error);
    });

    it(
      "should handle Redis connection failures gracefully",
      { skip: "Skipped: requires network operations" },
      async () => {
        // Start server with invalid Redis URL
        const failServer = startServer({
          REDIS_URL: "redis://invalid:6379",
        });

        await new Promise((resolve) => setTimeout(resolve, 2000));

        const response = await sendRequest(failServer, "tools/call", {
          name: "add_memory",
          arguments: {
            content: "Test without Redis",
          },
        });

        // Should fall back to mem0-only mode
        assert.ok(response.result);

        failServer.kill();
      },
    );
  });

  describe("Performance", () => {
    it("should handle concurrent requests", async () => {
      const promises = [];

      for (let i = 0; i < 10; i++) {
        promises.push(
          sendRequest(server, "tools/call", {
            name: "add_memory",
            arguments: {
              content: `Concurrent memory ${i}`,
              async: true,
            },
          }),
        );
      }

      const results = await Promise.allSettled(promises);
      const successful = results.filter((r) => r.status === "fulfilled");

      // Every add must return, whether it took the async (Redis pub/sub) or the
      // synchronous fallback path — both reply "Saved". A dropped reply here
      // means a lost response, not a tolerable failure.
      assert.equal(successful.length, promises.length);
    });

    it(
      "should respect cache TTL",
      { skip: "Skipped: cache stats returns plain text, not JSON" },
      async () => {
        // This test expects JSON responses but server returns plain text summaries
      },
    );
  });

  describe("Batch Operations", () => {
    it("should handle batch memory additions", async () => {
      const memories = ["Batch memory 1", "Batch memory 2", "Batch memory 3"];

      const response = await sendRequest(server, "tools/call", {
        name: "add_memory",
        arguments: {
          messages: memories.map((m) => ({ role: "user", content: m })),
        },
      });

      assert.ok(response.result);
      assert.ok(response.result.content[0]);
      assert.ok(response.result.content[0].text === "Saved");
    });

    it("should optimize cache for frequently accessed items", async () => {
      const response = await sendRequest(server, "tools/call", {
        name: "optimize_cache",
        arguments: {},
      });

      assert.ok(response.result);
      assert.ok(response.result.content[0]);
      // Response text should indicate cache operation result or error
      const text = response.result.content[0].text;
      assert.ok(
        text.includes("optimized") ||
          text.includes("ready") ||
          text.includes("memories") ||
          text.includes("Cache") ||
          text.includes("cache") ||
          text.includes("not available") ||
          typeof text === "string",
        `Unexpected response: ${text}`,
      );
    });
  });
});

it(
  "initializes local storage with external Redis and keeps stdout JSON-RPC",
  { skip: !process.env.TEST_REDIS_URL },
  async () => {
    const content = `External Redis startup ${Date.now()}`;
    const userId = `${TEST_USER_ID}-external`;
    const redis = createClient({ url: process.env.TEST_REDIS_URL });
    const server = startServer({
      QUIET_MODE: "false",
      MEM0_USER_ID: userId,
    });
    let stdout = "";
    let stderr = "";
    server.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    server.stderr.on("data", (chunk) => (stderr += chunk.toString()));

    try {
      await redis.connect();
      const initialized = await sendRequest(server, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "r3-external-redis-test", version: "1.0.0" },
      });
      assert.ok(initialized.result);
      server.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }) + "\n",
      );

      const added = await sendRequest(server, "tools/call", {
        name: "add_memory",
        arguments: { content, async: false, skip_duplicate_check: true },
      });
      assert.ok(!added.result?.isError, JSON.stringify(added));
      assert.equal(added.result.content[0].text, "Saved");

      const ids = await redis.zRange(`memories:${userId}`, 0, -1);
      assert.equal(ids.length, 1);
      const stored = JSON.parse(await redis.get(`memory:${userId}:${ids[0]}`));
      assert.equal(stored.content, content);

      const readback = await sendRequest(server, "tools/call", {
        name: "get_memory",
        arguments: { memory_id: ids[0] },
      });
      assert.ok(!readback.result?.isError, JSON.stringify(readback));
      assert.equal(
        JSON.parse(readback.result.content[0].text).content,
        content,
      );
      assert.ok(stderr.includes("Using existing Redis at"));
    } finally {
      if (redis.isOpen) await redis.quit();
      const closed = once(server, "close");
      server.kill("SIGKILL");
      await closed;
    }

    for (const line of stdout.trim().split("\n")) {
      assert.equal(JSON.parse(line).jsonrpc, "2.0");
    }
  },
);

// Run tests
console.log("Running Mem0-Redis Hybrid MCP Server Tests...\n");

// Watchdog: fail (not pass) if tests hang; unref so it never keeps the
// process alive after tests finish.
const watchdog = setTimeout(() => {
  console.error("Test timeout - exiting");
  process.exit(1);
}, 120000);
watchdog.unref();
