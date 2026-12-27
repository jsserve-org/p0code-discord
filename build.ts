/** Builds dist/{plugin.mjs,manifest.json} and the .tgz release that `p0 plugin add` takes. */
import manifest from "./manifest.json" with { type: "json" };
import packageJson from "./package.json" with { type: "json" };

if (manifest.version !== packageJson.version) {
  throw new Error("manifest.json and package.json versions differ.");
}
await Bun.$`rm -rf dist`;
const built = await Bun.build({
  entrypoints: ["src/index.ts"],
  outdir: "dist",
  naming: "plugin.mjs",
  target: "node",
  // Self-contained: the packaged desktop app has no `effect` package for a plugin to import.
  // Minifying also drops the build machine's file paths from the bundle.
  minify: true,
});
if (!built.success) throw new AggregateError(built.logs, "Build failed");
await Bun.write("dist/manifest.json", Bun.file("manifest.json"));

const archive = `p0code-discord-${manifest.version}.tgz`;
await Bun.$`tar -czf ${archive} manifest.json plugin.mjs`
  .cwd("dist")
  .env({ ...process.env, COPYFILE_DISABLE: "1" });
const hash = new Bun.CryptoHasher("sha256");
hash.update(await Bun.file(`dist/${archive}`).bytes());
await Bun.write(`dist/${archive}.sha256`, `${hash.digest("hex")}  ${archive}\n`);
