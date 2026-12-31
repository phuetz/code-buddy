/**
 * Tests for Web Search Grounding
 */

import { EventEmitter } from "node:events";

const { httpsRequestMock } = vi.hoisted(() => ({
  httpsRequestMock: vi.fn(),
}));

vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  return { ...actual, request: httpsRequestMock };
});

import {
  WebSearchManager,
  getWebSearchManager,
  resetWebSearchManager,
} from "../../src/context/web-search-grounding";

function mockDuckDuckGoResults(count = 5): void {
  const html = Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    return `<a class="result__a" href="https://example.com/${number}">Result ${number}</a>` +
      `<a class="result__snippet">Snippet ${number}</a>`;
  }).join("\n");

  httpsRequestMock.mockImplementation((
    _options: unknown,
    callback: (response: import("node:http").IncomingMessage) => void,
  ) => {
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: {},
      resume: vi.fn(),
    }) as unknown as import("node:http").IncomingMessage;
    const request = Object.assign(new EventEmitter(), {
      end: vi.fn(() => queueMicrotask(() => {
        callback(response);
        response.emit("data", html);
        response.emit("end");
      })),
      destroy: vi.fn(),
    });
    return request;
  });
}

describe("WebSearchManager", () => {
  let manager: WebSearchManager;

  beforeEach(() => {
    httpsRequestMock.mockReset();
    mockDuckDuckGoResults();
    resetWebSearchManager();
    manager = new WebSearchManager({
      engine: "duckduckgo",
      maxResults: 5,
      cache: {
        enabled: true,
        ttl: 60000,
      },
      timeout: 10000,
    });
  });

  afterEach(() => {
    resetWebSearchManager();
  });

  describe("Configuration", () => {
    it("should accept custom configuration", () => {
      const customManager = new WebSearchManager({
        engine: "brave",
        maxResults: 10,
        safeSearch: "strict",
      });

      const status = customManager.formatStatus();

      expect(status).toContain("brave");
      expect(status).toContain("10");
    });

    it("should default to DuckDuckGo", () => {
      const defaultManager = new WebSearchManager();
      const status = defaultManager.formatStatus();

      expect(status).toContain("duckduckgo");
    });
  });

  describe("Search Functionality", () => {
    it("should perform search and return results", async () => {
      const response = await manager.search("typescript tutorial");

      expect(response.query).toBe("typescript tutorial");
      expect(response.engine).toBe("duckduckgo");
      expect(response.results).toHaveLength(5);
      expect(response.results[0]).toMatchObject({
        title: "Result 1",
        url: "https://example.com/1",
        snippet: "Snippet 1",
        source: "duckduckgo",
      });
      expect(response.searchTime).toBeGreaterThanOrEqual(0);
      expect(response.timestamp).toBeDefined();
      expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    });

    it("should respect maxResults option", async () => {
      const response = await manager.search("javascript", { maxResults: 3 });

      expect(response.results.map((result) => result.title)).toEqual([
        "Result 1",
        "Result 2",
        "Result 3",
      ]);
      expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("Caching", () => {
    it("should cache results", async () => {
      const spy = jest.fn();
      manager.on("cache:hit", spy);

      // First search populates cache
      const first = await manager.search("test query");
      // Second search should hit cache without another transport request.
      const second = await manager.search("test query");

      expect(second).toBe(first);
      expect(spy).toHaveBeenCalledWith({ query: "test query", engine: "duckduckgo" });
      expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    });

    it("should clear cache", () => {
      const spy = jest.fn();
      manager.on("cache:cleared", spy);

      manager.clearCache();

      expect(spy).toHaveBeenCalled();
    });
  });

  describe("Grounding Context", () => {
    it("should generate grounding context", async () => {
      const context = await manager.getGroundingContext("test query");

      expect(context.query).toBe("test query");
      expect(context.results).toHaveLength(5);
      expect(context.summary).toContain("Snippet 1");
      expect(context.citations).toContain("[1] Result 1 - https://example.com/1");
      expect(context.confidence).toBeGreaterThanOrEqual(0);
      expect(context.confidence).toBeLessThanOrEqual(1);
    });
  });

  describe("Context Formatting", () => {
    it("should format search results for context", async () => {
      const formattedContext = await manager.searchForContext("test");

      expect(formattedContext).toContain("Web Search Results");
      expect(formattedContext).toContain("test");
      expect(formattedContext).toContain("Result 1");
      expect(formattedContext).toContain("https://example.com/1");
    });

    it("should handle search errors gracefully", async () => {
      const errorManager = new WebSearchManager({
        engine: "google", // No API key configured
        timeout: 1000,
      });

      const result = await errorManager.searchForContext("test");

      // Should return a valid result string (either with results or empty/error message)
      expect(typeof result).toBe("string");
      // Should contain search header or error message
      expect(result.includes("Web Search Results") || result.includes("failed")).toBe(true);
    });
  });

  describe("Status Formatting", () => {
    it("should format status correctly", () => {
      const status = manager.formatStatus();

      expect(status).toContain("Web Search Grounding");
      expect(status).toContain("Engine:");
      expect(status).toContain("Max Results:");
      expect(status).toContain("Safe Search:");
      expect(status).toContain("Cache:");
      expect(status).toContain("Available Engines:");
    });

    it("should show API key status", () => {
      const managerWithKeys = new WebSearchManager({
        apiKeys: {
          brave: "test-key",
        },
      });

      const status = managerWithKeys.formatStatus();

      expect(status).toContain("brave (API key configured)");
    });
  });

  describe("Event Emission", () => {
    it("should emit search:start event", async () => {
      const handler = jest.fn();
      manager.on("search:start", handler);

      const shortTimeoutManager = new WebSearchManager({
        engine: "duckduckgo",
        maxResults: 1,
        timeout: 500,
      });
      shortTimeoutManager.on("search:start", handler);

      await shortTimeoutManager.search("test");

      // The event should have been emitted before any error
      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({
          query: "test",
          engine: "duckduckgo",
        })
      );
    });
  });

  describe("Singleton Pattern", () => {
    it("should return same instance", () => {
      const instance1 = getWebSearchManager();
      const instance2 = getWebSearchManager();

      expect(instance1).toBe(instance2);
    });

    it("should reset singleton", () => {
      const instance1 = getWebSearchManager();
      resetWebSearchManager();
      const instance2 = getWebSearchManager();

      expect(instance1).not.toBe(instance2);
    });
  });
});
