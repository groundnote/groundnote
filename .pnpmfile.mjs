// pnpm loads this file on every install and on `pnpm pack`; it sets only the beforePacking hook, which shapes the
// package.json of the npm package (docs/releasing.md, npm package). The package carries no embedder: through
// onnxruntime-node and sharp it made `npm install -g groundnote` fetch about 520 MB, CUDA binaries included, and the
// overrides of pnpm-workspace.yaml do not apply outside this repository. The Docker image and a build from source
// install from package.json as it is and keep the embedder for stages b and c. `publishConfig` cannot do this: pnpm
// lets it override only entry points, `engines`, `type`, `os`, `cpu` and `libc`, never a dependency field.
const EMBEDDER = ["@huggingface/transformers"];

/** @typedef {Record<string, unknown> & { optionalDependencies?: Record<string, string> }} Manifest */

export const hooks = {
  /**
   * @param {Manifest} pkg
   * @returns {Manifest}
   */
  beforePacking(pkg) {
    if (pkg.optionalDependencies === undefined) return pkg;
    const packed = { ...pkg, optionalDependencies: Object.fromEntries(Object.entries(pkg.optionalDependencies).filter(([name]) => !EMBEDDER.includes(name))) };
    if (Object.keys(packed.optionalDependencies).length === 0) delete packed.optionalDependencies;
    return packed;
  },
};
