/**
 * Fresh-install test: does the package work for someone installing it for the first time?
 *
 * The unit tests run inside this repo, where dev dependencies and cached models hide
 * problems a real user hits. This installs the actual package into an empty folder, with
 * an empty home folder, and drives it over MCP the way a client does. It needs no API key
 * and makes no paid calls, but it downloads about 600MB the way a first-time user would.
 *
 *   node scripts/test-fresh-install.mjs                       # pack and test this checkout
 *   node scripts/test-fresh-install.mjs --package <name@ver>  # test a published version
 *   node scripts/test-fresh-install.mjs --short-path          # skip the long install path
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixture = join(repo, "scripts", "fixtures", "teapot.jpg");
const NAME = "@jimothy-snicket/gemini-image-mcp";
const args = process.argv.slice(2);
const packageArg = args.includes("--package") ? args[args.indexOf("--package") + 1] : undefined;

// `npx` on Windows installs under C:\Users\<name>\AppData\Local\npm-cache\_npx\<16 hex>, which
// is 75 characters for a 20-letter user name. Pad to that length so a path that only just fits
// here can't break on someone else's machine (Windows refuses many paths over 259 characters).
const NPX_BASE_LENGTH = 75;

// Windows can only run npm.cmd through a shell, which splits on spaces, so quote there. Without
// a shell (macOS, Linux) quotes would become part of the path.
const windows = process.platform === "win32";
const npm = (npmArgs, cwd) =>
  execFileSync("npm", windows ? npmArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : npmArgs, {
    cwd,
    encoding: "utf8",
    shell: windows,
    maxBuffer: 1 << 26,
  });

function check(ok, message) {
  if (!ok) throw new Error(message);
  console.log(`  ok  ${message}`);
}

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "gim-fresh-")));
let failed = false;
try {
  let spec = packageArg;
  if (!spec) {
    npm(["pack", "--silent", "--ignore-scripts", "--pack-destination", root], repo);
    const { version } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    spec = join(root, `jimothy-snicket-gemini-image-mcp-${version}.tgz`);
  }

  const pad = args.includes("--short-path") ? 1 : Math.max(1, NPX_BASE_LENGTH - root.length - 1);
  const app = join(root, "p".repeat(pad));
  const home = join(root, "home");
  mkdirSync(app);
  mkdirSync(home);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "fresh", private: true }));
  console.log(`Installing ${spec}\n  into ${app} (${app.length} characters)`);
  npm(["install", "--no-audit", "--no-fund", spec], app);

  const require = createRequire(join(app, "package.json"));
  const load = (id) => import(pathToFileURL(require.resolve(id)).href);
  const { Client } = await load("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await load("@modelcontextprotocol/sdk/client/stdio.js");
  // Read pixels in a child process: loading sharp here would lock its DLL and stop
  // Windows deleting the test folder afterwards.
  const alphaSamples = (file) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "-e",
          `require("sharp")(process.argv[1]).raw().toBuffer({ resolveWithObject: true }).then(({ data, info }) => {
            const at = (x, y) => data[(y * info.width + x) * info.channels + 3];
            console.log(JSON.stringify({ channels: info.channels, left: at(5, 5), right: at(info.width - 6, 5),
              subject: at(info.width >> 1, Math.round(info.height * 0.6)) }));
          })`,
          file,
        ],
        { cwd: app, encoding: "utf8" },
      ),
    );
  const installed = JSON.parse(readFileSync(join(app, "node_modules", NAME, "package.json"), "utf8")).version;

  const session = async (label) => {
    console.log(`\n${label}`);
    const started = Date.now();
    let log = "";
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(app, "node_modules", NAME, "dist", "index.js")],
      cwd: app,
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        npm_config_cache: process.env.npm_config_cache ?? npm(["config", "get", "cache"], homedir()).trim(),
        OUTPUT_DIR: join(home, "images"),
        GEMINI_API_KEY: "not-a-real-key",
        LOG_LEVEL: "debug",
      },
    });
    transport.stderr?.on("data", (d) => (log += d));
    const client = new Client({ name: "fresh-install-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      check(client.getServerVersion()?.version === installed, `server starts and reports version ${installed}`);
      const names = (await client.listTools()).tools.map((t) => t.name).sort().join(", ");
      check(names === "generate_image, process_image", `tools listed: ${names}`);

      const result = await client.callTool(
        { name: "process_image", arguments: { imagePath: fixture, removeBackground: { mode: "auto" }, filename: "cutout" } },
        undefined,
        { timeout: 10 * 60_000 },
      );
      const text = result.content?.[0]?.text ?? "";
      check(!result.isError, result.isError ? `background removal failed: ${text}` : "background removal returned an image");

      const alpha = alphaSamples(JSON.parse(text).imagePath);
      check(alpha.channels === 4, "the image has an alpha channel");
      check(alpha.left === 0 && alpha.right === 0, "the background is transparent");
      check(alpha.subject > 240, "the subject is still solid");
      console.log(`  (${((Date.now() - started) / 1000).toFixed(0)}s)`);
      return log;
    } catch (err) {
      console.error(`\n--- server log ---\n${log.split("\n").slice(-25).join("\n")}\n---`);
      throw err;
    } finally {
      await client.close();
    }
  };

  await session("First use (downloads the background-removal engine and model)");
  const second = await session("Second use, in a new process");
  check(!/installing it once/.test(second), "the engine was not installed again");
  console.log("\nPASS");
} catch (err) {
  failed = true;
  console.error(`\nFAIL: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
process.exit(failed ? 1 : 0);
