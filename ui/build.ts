import { rm } from "node:fs/promises";
import bunPluginTailwind from "bun-plugin-tailwind";

// OV_UI_OUTDIR lets verification builds go elsewhere without touching the served dist.
const outdir = process.env.OV_UI_OUTDIR ?? "./dist";
await rm(outdir, { recursive: true, force: true });

const result = await Bun.build({
	entrypoints: ["./index.html"],
	outdir,
	// Absolute asset URLs: the SPA is served at nested routes such as
	// /agents/<name>, where "./chunk-*.js" would resolve to /agents/chunk-*.js
	// and get the index.html fallback instead of the script (blank page on reload).
	publicPath: "/",
	plugins: [bunPluginTailwind],
	minify: true,
	sourcemap: "linked",
	target: "browser",
});

if (!result.success) {
	for (const log of result.logs) console.error(log);
	process.exit(1);
}

for (const out of result.outputs) {
	console.log(`  ${out.path}  ${(out.size / 1024).toFixed(2)} KB`);
}
