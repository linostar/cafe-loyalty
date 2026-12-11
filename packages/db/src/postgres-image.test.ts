import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const FILES = ["deploy/compose.yaml", "compose.dev.yaml", ".github/workflows/ci.yml"];
const pinOf = (file: string): string | undefined => /image: (postgres:\S+@sha256:[0-9a-f]{64})/.exec(readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8"))?.[1];

describe("the PostgreSQL image", () => {
  it("is the same digest in production, development and CI, so the tests run on the server production runs", () => {
    const production = pinOf("deploy/compose.yaml");
    expect(production).toBeDefined();
    expect(Object.fromEntries(FILES.map((file) => [file, pinOf(file)]))).toEqual(Object.fromEntries(FILES.map((file) => [file, production])));
  });
});
