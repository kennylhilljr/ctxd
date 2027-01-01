// Preloaded with NODE_OPTIONS by test/unit/cli-lazy-load.test.ts: appends every module URL this
// process loads to the file named by CTXD_TEST_MODULE_LOG.
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const log = process.env.CTXD_TEST_MODULE_LOG;
if (log) {
  registerHooks({
    load(url, context, nextLoad) {
      appendFileSync(log, `${url}\n`);
      return nextLoad(url, context);
    },
  });
}
