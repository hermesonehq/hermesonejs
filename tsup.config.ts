import { defineConfig } from 'tsup';
 
export default defineConfig({
    format: ['cjs', 'esm'],
    entry: ['./src/index.ts', './src/install.ts', './src/cli.ts'],
    dts: true,
    shims: true,
    skipNodeModulesBundle: true,
    clean: true,
});
