import { describe, expect, it } from "vitest";

import { resolveUserPath } from "../src/user-path.js";

describe("cross-platform user paths", () => {
  it.each([
    ["/c/Users/fanda/.dxc/input.json", "C:\\Users\\fanda\\.dxc\\input.json"],
    ["/cygdrive/c/Users/fanda/input.json", "C:\\Users\\fanda\\input.json"],
    ["/mnt/c/Users/fanda/input.json", "C:\\Users\\fanda\\input.json"],
    ["C:/Users/fanda/input.json", "C:\\Users\\fanda\\input.json"],
    ["C:\\Users\\fanda\\input.json", "C:\\Users\\fanda\\input.json"],
    ["relative/input.json", "D:\\workspace\\relative\\input.json"],
    ["~/input.json", "C:\\Users\\fanda\\input.json"],
  ])("resolves Windows input %s", (input, expected) => {
    expect(
      resolveUserPath({
        currentDirectory: "D:\\workspace",
        homeDirectory: "C:\\Users\\fanda",
        input,
        platform: "win32",
      }),
    ).toBe(expected);
  });

  it("does not reinterpret POSIX /c paths on macOS", () => {
    expect(
      resolveUserPath({
        currentDirectory: "/Users/fanda/workspace",
        homeDirectory: "/Users/fanda",
        input: "/c/content/input.json",
        platform: "darwin",
      }),
    ).toBe("/c/content/input.json");
  });

  it("uses POSIX home expansion independently of the runner platform", () => {
    expect(
      resolveUserPath({
        currentDirectory: "/Users/fanda/workspace",
        homeDirectory: "/Users/fanda",
        input: "~/content/input.json",
        platform: "darwin",
      }),
    ).toBe("/Users/fanda/content/input.json");
  });
});
