import {defineConfig} from "@playwright/test";
export default defineConfig({
  testDir: "e2e", timeout: 60000, retries: 0, workers: 2, reporter: [["list"], ["json", {outputFile: "results/playwright.json"}]],
  use: {launchOptions: {executablePath: process.env.CHROME_PATH || undefined, args: ["--no-sandbox"]}},
  projects: [
    {name: "desktop", use: {viewport: {width: 1366, height: 768}}},
    {name: "tablet", use: {viewport: {width: 1024, height: 768}, hasTouch: true, isMobile: false}},
  ],
});
