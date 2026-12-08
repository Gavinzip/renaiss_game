import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { build } from "esbuild";

const release = JSON.parse(readFileSync(
  new URL("../apps/client/src/game/assets/staticAssetReleaseManifest.json", import.meta.url), "utf8"
));
const env = {
  ...process.env,
  VITE_STATIC_ASSET_BASE_URL: release.publicBaseUrl,
  RENAISS_WEB_BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA || process.env.RENAISS_WEB_BUILD_ID
};

execFileSync("pnpm", ["--filter", "@renaiss-game/server", "typecheck"], { env, stdio: "inherit" });
execFileSync("pnpm", ["--filter", "@renaiss-game/client", "build"], { env, stdio: "inherit" });
execFileSync(process.execPath, ["tools/audit_static_assets.mjs"], { stdio: "inherit" });
execFileSync(process.execPath, ["tools/manage_static_asset_release.mjs", "--assert-build"], { stdio: "inherit" });

await build({
  entryPoints: ["apps/server/src/realtime/vercelGame.ts"],
  outfile: "apps/server/dist/vercel-game.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' }
});
