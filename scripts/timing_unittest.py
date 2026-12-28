"""Run the normal unittest suite and write per-test wall times outside stdout."""
import json
import sys
import time
import unittest


class TimedResult(unittest.TextTestResult):
    def startTest(self, test):
        self.started = time.perf_counter()
        self.before = self.counts()
        super().startTest(test)

    def counts(self):
        return (len(self.errors) + len(self.failures) + len(self.unexpectedSuccesses),
                len(self.skipped), len(self.expectedFailures))

    def stopTest(self, test):
        elapsed = (time.perf_counter() - self.started) * 1000
        failed, skipped, expected = self.counts()
        status = ("失败" if failed > self.before[0] else
                  "跳过" if skipped > self.before[1] else
                  "预期失败" if expected > self.before[2] else "通过")
        module = test.__class__.__module__
        record = dict(file=module.replace(".", "/") + ".py", name=test.id(),
                      kind="用例", ms=elapsed, status=status)
        print(json.dumps(record), file=output, flush=True)
        super().stopTest(test)


if __name__ == "__main__":
    with open(sys.argv.pop(1), "w", encoding="utf-8") as output:
        unittest.main(module=None, testRunner=unittest.TextTestRunner(
            verbosity=0, resultclass=TimedResult))
