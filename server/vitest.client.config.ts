import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      vscode: path.resolve(import.meta.dirname, "client-test/vscode.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["client-test/**/*.test.ts"],
  },
});
