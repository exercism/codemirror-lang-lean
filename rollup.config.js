import typescript from "rollup-plugin-ts";
import { lezer } from "@lezer/generator/rollup";

import { cpSync } from "node:fs";

// The completion index (src/data/) is loaded with import() at run time and
// left out of the bundle: it is copied next to it, as separate files, so a
// bundler that splits code gives each its own chunk.
const completionData = {
  name: "completion-data",
  resolveId(source) {
    if (/(^|\/)data\/loaders\.js$/.test(source)) return { id: "./data/loaders.js", external: true };
    return null;
  },
  writeBundle() {
    cpSync("src/data", "dist/data", {
      recursive: true,
      filter: (f) => !f.endsWith(".d.ts"),
    });
  },
};

export default {
  input: "src/index.ts",
  external: (id) => id != "tslib" && !/^(\.?\/|\w:)/.test(id),
  output: [
    { file: "dist/index.cjs", format: "cjs" },
    { dir: "./dist", format: "es" },
  ],
  plugins: [completionData, lezer(), typescript()],
};
