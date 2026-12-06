import { describe, expect, it } from "vitest";
import { exitCodeFor } from "../src/exit-code.js";
import { ApiError, NetworkError } from "../src/http.js";
import { NotInstalledError } from "../src/not-installed-error.js";
import { UsageError } from "../src/usage-error.js";

describe("exitCodeFor", () => {
  it("maps UsageError to 2 (usage/validation) -- a local argument-validation failure, not the generic 1 (ahood-cli#80)", () => {
    expect(exitCodeFor(new UsageError("Usage: ahood skill add <owner>/<skill>[@version]"))).toBe(2);
  });

  it("maps NotInstalledError to 5 (not found) -- the local half of the same class a registry 404 is (ahood-cli#255)", () => {
    expect(exitCodeFor(new NotInstalledError("alice/foo is not installed"))).toBe(5);
  });

  it("maps 401/403 to 4 (auth)", () => {
    expect(exitCodeFor(new ApiError(401, "unauthorized"))).toBe(4);
    expect(exitCodeFor(new ApiError(403, "forbidden"))).toBe(4);
  });

  it("maps 404 to 5 (not found)", () => {
    expect(exitCodeFor(new ApiError(404, "not found"))).toBe(5);
  });

  it("maps 4xx validation errors to 2 (usage/validation)", () => {
    expect(exitCodeFor(new ApiError(400, "bad request"))).toBe(2);
    expect(exitCodeFor(new ApiError(409, "conflict"))).toBe(2);
  });

  it("maps 5xx server errors to 6, not 2 -- an upstream failure isn't a usage error (ahood-cli#31)", () => {
    expect(exitCodeFor(new ApiError(500, "internal error"))).toBe(6);
    expect(exitCodeFor(new ApiError(502, "bad gateway"))).toBe(6);
    expect(exitCodeFor(new ApiError(503, "unavailable"))).toBe(6);
  });

  it("maps 429 and 408 to 6, not 2 -- 'come back later' is retryable, not a usage error (ahood-cli#256)", () => {
    expect(exitCodeFor(new ApiError(429, "rate limited"))).toBe(6);
    expect(exitCodeFor(new ApiError(408, "request timeout"))).toBe(6);
  });

  it("maps NetworkError to 6", () => {
    expect(exitCodeFor(new NetworkError("fetch failed"))).toBe(6);
  });

  it("maps anything else to 1 (general error)", () => {
    expect(exitCodeFor(new Error("boom"))).toBe(1);
    expect(exitCodeFor("not even an error")).toBe(1);
  });
});
