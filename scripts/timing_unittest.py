"""Run the normal unittest suite and write per-test wall times outside stdout."""
import json
import sys
import time
import unittest

live = False


class TimedResult(unittest.TextTestResult):
    def startTest(self, test):
        if live:
            print('@@cainflow ' + json.dumps(dict(start=test.id())), file=sys.stderr, flush=True)
        self.started = time.perf_counter()
        self.before = self.counts()
        self.error_counts = (len(self.errors), len(self.failures))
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
        if live:
            for failures, count in zip((self.errors, self.failures), self.error_counts):
                if len(failures) > count:
                    record['error'] = failures[-1][1][-4000:]
            print('@@cainflow ' + json.dumps(record), file=sys.stderr, flush=True)
        else:
            print(json.dumps(record), file=output, flush=True)
        super().stopTest(test)


if __name__ == "__main__":
    destination = sys.argv.pop(1)
    live = destination == '--live'
    if live:
        unittest.main(module=None, testRunner=unittest.TextTestRunner(
            verbosity=0, resultclass=TimedResult))
    else:
        with open(destination, "w", encoding="utf-8") as output:
            unittest.main(module=None, testRunner=unittest.TextTestRunner(
                verbosity=0, resultclass=TimedResult))
