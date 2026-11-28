import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (file) =>
  JSON.parse(await readFile(new URL(`../${file}`, import.meta.url), "utf8"));

// The Official MCP Registry publishes server.json and checks it against the
// npm package: its name against package.json's mcpName, its version against
// a published version. A release that bumps package.json alone would
// publish the previous version to the registry.
test("server.json matches package.json", async () => {
  const pkg = await read("package.json");
  const server = await read("server.json");

  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.deepEqual(
    server.packages.map((entry) => [
      entry.registryType,
      entry.identifier,
      entry.version,
    ]),
    [["npm", pkg.name, pkg.version]],
  );
  // The registry rejects longer descriptions.
  assert.ok(server.description.length <= 100);
});
