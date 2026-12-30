import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { selectReleaseTags } from "./sync-releases.mjs";

const webhook = "https://discord.example/webhook";
const preload = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async (url, { method, body }) => {
    console.log("request " + JSON.stringify({ url, method, body: JSON.parse(body) }));
    if (url === "${webhook}?wait=true") return Response.json({ channel_id: "123" });
    if (url === "${webhook}?thread_id=123") {
      if (process.env.MOCK_REPLY_FAILURE) throw new TypeError("Connection failed");
      return new Response(null, { status: 204 });
    }
    throw new Error("Unexpected request: " + url);
  };
`)}`;

test("The release announcer posts a silent thread and a News reply once", async (t) => {
  const repo = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
  const root = await mkdtemp(path.join(repo, ".announce-releases-test-"));
  assert.equal(path.dirname(root), repo);
  t.after(() => rm(root, { recursive: true, force: true }));

  const script = path.join(root, ".github", "scripts", "announce-releases.mjs");
  const app = path.join(root, "apps", "releases");
  const content = path.join(app, "src", "content", "releases", "sample");
  const checkpoint = path.join(app, "announced.json");
  await mkdir(path.dirname(script), { recursive: true });
  await mkdir(content, { recursive: true });
  await copyFile(new URL("./announce-releases.mjs", import.meta.url), script);
  await writeFile(path.join(app, "repos.json"), JSON.stringify([
    { owner: "example", repo: "sample", displayName: "Sample", status: "enrolled", family: "rpgm-tools", enrolledAt: "2020-01-01" },
  ]));
  await writeFile(path.join(app, "discord-families.json"), JSON.stringify({
    "rpgm-tools": { username: "Press", namePrefix: "", footer: { default: "{title}" } },
  }));
  const release = `---
repo: "example/sample"
version: "v1.0.0"
publishedAt: "${new Date().toISOString()}"
url: "https://example.test/releases/v1.0.0"
---
Release notes.
`;
  await writeFile(path.join(content, "v1.0.0.md"), release);
  await writeFile(path.join(content, "v1.1.0-beta.1.md"), release.replaceAll("v1.0.0", "v1.1.0-beta.1"));
  await writeFile(checkpoint, JSON.stringify(["sample/v0.9.0"]));

  const run = (replyFailure = "") => execFileSync(process.execPath, ["--import", preload, script], {
    encoding: "utf8",
    env: { DISCORD_WEBHOOK_RPGM_TOOLS: webhook, DISCORD_RPGM_TOOLS_ROLE_ID: "456", MOCK_REPLY_FAILURE: replyFailure },
    timeout: 10_000,
    windowsHide: true,
  })
    .split(/\r?\n/)
    .filter((line) => line.startsWith("request "))
    .map((line) => JSON.parse(line.slice(8)));

  const requests = run();
  assert.deepEqual(requests.map(({ url, method }) => [url, method]), [
    [`${webhook}?wait=true`, "POST"],
    [`${webhook}?thread_id=123`, "POST"],
  ]);
  assert.equal(requests[0].body.thread_name, "Sample v1.0.0");
  assert.equal(requests[0].body.flags, 4096);
  assert.deepEqual(requests[0].body.allowed_mentions, { parse: [] });
  assert.match(requests[1].body.content, /^<@&456> Sample v1\.0\.0 has shipped!/);
  assert.deepEqual(requests[1].body.allowed_mentions, { roles: ["456"] });
  assert.deepEqual(JSON.parse(await readFile(checkpoint, "utf8")), ["sample/v0.9.0", "sample/v1.0.0"]);
  assert.deepEqual(run(), []);

  await writeFile(checkpoint, JSON.stringify(["sample/v0.9.0"]));
  assert.equal(run("1").length, 2);
  assert.deepEqual(JSON.parse(await readFile(checkpoint, "utf8")), ["sample/v0.9.0", "sample/v1.0.0"]);
  assert.deepEqual(run(), []);
});

const publishedAt = "2026-12-30T12:00:00Z";
const releases = [
  { tag_name: "v0.9.0", published_at: publishedAt, prerelease: true },
  { tag_name: "v1.2.0-beta.2", published_at: publishedAt },
  { tag_name: "v1.2.0-beta.3", published_at: publishedAt, draft: true },
  { tag_name: "v1.2.0-beta.4", published_at: null },
  { tag_name: "v1.2.0-edge.1", published_at: publishedAt },
  { tag_name: "v1.2.0-rc.1", published_at: publishedAt },
];

test("only opted-in repos list published numbered betas", () => {
  const tags = [...releases.map((release) => release.tag_name), "v1.2.0-beta.5"];
  assert.deepEqual(selectReleaseTags({}, tags, releases), ["v0.9.0"]);
  assert.deepEqual(selectReleaseTags({ includeBetas: true }, tags, releases), ["v0.9.0", "v1.2.0-beta.2"]);
});

test("beta tags use the same prefix as stable tags", () => {
  const prefixed = releases.map((release) => ({ ...release, tag_name: `app-${release.tag_name}` }));
  assert.deepEqual(
    selectReleaseTags({ tagPrefix: "app-", includeBetas: true }, ["v1.0.0", "app-v1.0.0"], [...releases, ...prefixed]),
    ["app-v1.0.0", "app-v1.2.0-beta.2"],
  );
});
