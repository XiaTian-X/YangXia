import { defineConfig } from "vitest/config";

// 从主仓根目录运行。限合成档案，耗时的整周复演不加入日常单测。
export default defineConfig({
  test: {
    maxWorkers: 1,
    include: [
      "packages/course-core/test/elective-week.test.ts",
      "packages/course-core/test/research/*.test.ts",
      "apps/server/test/research/*.test.ts",
      "apps/server/test/research/*.integration.ts",
    ],
  },
});
