import { describe, expect, it } from "vitest";
import { parseModel } from "./config.js";

describe("parseModel", () => {
  it("parses provider/model", () => {
    expect(parseModel("opencode-go/deepseek-v4.1-flash")).toEqual({
      providerID: "opencode-go",
      id: "deepseek-v4.1-flash",
    });
  });

  it("parses the v2 provider/model#variant form", () => {
    expect(parseModel("opencode-go/deepseek-v4.1-flash#high")).toEqual({
      providerID: "opencode-go",
      id: "deepseek-v4.1-flash",
      variant: "high",
    });
  });

  it("keeps slashes inside the model id", () => {
    expect(parseModel("openrouter/deepseek/deepseek-v4.1-flash")).toEqual({
      providerID: "openrouter",
      id: "deepseek/deepseek-v4.1-flash",
    });
  });

  it("rejects a bare model name", () => {
    expect(() => parseModel("deepseek")).toThrow(/provider\/model/);
  });
});
