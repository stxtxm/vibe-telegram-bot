import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    env: {
      VIBE_PROJECT_DIR: "/tmp",
      TELEGRAM_BOT_TOKEN: "dummy",
      TELEGRAM_ALLOWED_USER_ID: "123",
    },
  },
});
