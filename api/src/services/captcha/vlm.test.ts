import { describe, expect, it } from "vitest";
import { parseText, parseTiles, vlmConfigFromEnv } from "./vlm.js";

describe("parseTiles", () => {
  it("reads the JSON answer", () => {
    expect(parseTiles('{"tiles":[3,1,9]}', 9)).toEqual([1, 3, 9]);
  });
  it("reads JSON wrapped in prose or a code fence", () => {
    expect(parseTiles('Sure!\n```json\n{"tiles": [2, 5]}\n```', 16)).toEqual([2, 5]);
  });
  it("falls back to plain numbers", () => {
    expect(parseTiles("Tiles 1, 4 and 7 contain buses.", 9)).toEqual([1, 4, 7]);
  });
  it("drops numbers outside the grid and duplicates", () => {
    expect(parseTiles('{"tiles":[0,2,2,10,16]}', 9)).toEqual([2]);
  });
  it("treats 'none' as no tiles", () => {
    expect(parseTiles("None of the tiles match.", 9)).toEqual([]);
    expect(parseTiles('{"tiles":[]}', 9)).toEqual([]);
  });
});

describe("parseText", () => {
  it("keeps only the characters", () => {
    expect(parseText(" aB3 xY \n")).toBe("aB3xY");
    expect(parseText('Answer: "7kQ2p"')).toBe("7kQ2p");
    expect(parseText("w8Pz\nThe image shows distorted text.")).toBe("w8Pz");
  });
});

describe("vlmConfigFromEnv", () => {
  it("defaults to a local Ollama", () => {
    expect(vlmConfigFromEnv({})).toMatchObject({
      url: "http://ollama:11434/v1",
      model: "qwen3-vl:8b-instruct",
    });
  });
  it("trims a trailing slash", () => {
    expect(vlmConfigFromEnv({ CAPTCHA_VLM_URL: "http://x:8000/v1/" }).url).toBe("http://x:8000/v1");
  });
});
