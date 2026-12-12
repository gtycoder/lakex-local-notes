import { realpathSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  server: {
    fs: {
      // worktree 的 node_modules 通常软链到主 clone；vite 默认拒绝软链外文件。
      allow: [process.cwd(), realpathSync(path.join(process.cwd(), "node_modules"))],
    },
  },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.render.test.tsx", "scripts/**/*.test.ts"],
    environment: "node",
    setupFiles: ["src/testSetup.ts"],
  },
});
