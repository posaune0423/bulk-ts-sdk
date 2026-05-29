import { assert, assertEquals } from "@std/assert";
import * as path from "jsr:@std/path@1.0.8";

const npmDir = path.fromFileUrl(new URL("../../npm", import.meta.url));
const srcDir = path.fromFileUrl(new URL("../../src", import.meta.url));

type NpmPackageJson = {
  main: unknown;
  module: unknown;
  types: unknown;
  exports: {
    ".": {
      import: unknown;
      require: unknown;
    };
  };
};

async function readNpmPackageJson(): Promise<NpmPackageJson | undefined> {
  try {
    return JSON.parse(await Deno.readTextFile(path.join(npmDir, "package.json")));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      console.info("Skipping npm package metadata test: run deno task build:npm <version> first.");
      return undefined;
    }
    throw error;
  }
}

async function readSourceFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory) {
      files.push(...await readSourceFiles(entryPath));
    } else if (entry.isFile && entry.name.endsWith(".ts")) {
      files.push(entryPath);
    }
  }
  return files;
}

Deno.test("npm package exposes Bun-compatible module metadata", async () => {
  const packageJson = await readNpmPackageJson();
  if (packageJson === undefined) return;

  assertEquals(packageJson.main, "./script/mod.js");
  assertEquals(packageJson.module, "./esm/mod.js");
  assertEquals(packageJson.types, "./esm/mod.d.ts");
  assertEquals(packageJson.exports["."].import, {
    types: "./esm/mod.d.ts",
    default: "./esm/mod.js",
  });
  assertEquals(packageJson.exports["."].require, {
    types: "./script/mod.d.ts",
    default: "./script/mod.js",
  });
});

Deno.test("npm package includes LLM guide", async () => {
  const packageJson = await readNpmPackageJson();
  if (packageJson === undefined) return;

  const llmGuide = path.join(npmDir, "llm.txt");
  const stat = await Deno.stat(llmGuide).catch(() => undefined);

  assert(stat?.isFile, `Expected LLM guide to exist: ${llmGuide}`);
});

Deno.test("runtime source avoids JSR-only std encoding imports for npm packages", async () => {
  const sourceFiles = await readSourceFiles(srcDir);
  const sources = await Promise.all(sourceFiles.map(async (file) => ({
    file,
    source: await Deno.readTextFile(file),
  })));

  for (const { file, source } of sources) {
    assert(!source.includes("@std/encoding"), `Unexpected npm-incompatible import in ${file}`);
  }
});
