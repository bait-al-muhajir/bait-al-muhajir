import {defineConfig} from "vitest/config";
export default defineConfig({test: {testTimeout: 60000, hookTimeout: 120000, include: ["unit/**/*.test.js", "integration/**/*.test.js", "stress/**/*.test.js"], fileParallelism: false}});
