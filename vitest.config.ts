import { configDefaults, defineConfig } from "vitest/config";

const TIMING_TESTS = "test/conformance/timing.test.ts";

export default defineConfig({
  test: {
    // The timing tests (NFR-3, HK-6) run by themselves after every other file: beside the parallel
    // suite they would measure how busy the machine is, not how fast ctxd is.
    projects: [
      {
        extends: true,
        test: {
          name: "main",
          // cloud/*/test holds the sibling projects' own tests (the mobile inbox Worker), so CI runs them too.
          include: ["test/**/*.test.ts", "cloud/*/test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, TIMING_TESTS],
          sequence: { groupOrder: 0 },
        },
      },
      { extends: true, test: { name: "timing", include: [TIMING_TESTS], sequence: { groupOrder: 1 } } },
    ],
    // Property tests take 2 to 5 seconds on a fast machine, so vitest's 5-second default fails them on
    // a loaded CI runner. A test that hangs still fails; one that needs longer sets its own timeout.
    testTimeout: 30_000,
    // `npm test` runs with --coverage, so CI fails when coverage drops below these floors.
    // Each floor is the measured level rounded down to a whole percent. Raise a floor when
    // coverage rises; never lower one to make a change pass, add tests instead.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary"],
      thresholds: {
        statements: 71,
        branches: 66,
        functions: 84,
        lines: 73,
        "src/access/**": { statements: 92, branches: 87, functions: 90, lines: 95 },
        "src/server/**": { statements: 66, branches: 48, functions: 82, lines: 70 },
        "src/sync/**": { statements: 92, branches: 88, functions: 98, lines: 94 },
      },
    },
  },
});
