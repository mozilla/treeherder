const path = require('path');

const STOPPED_STATUSES = {
  timedout: 'the global timeout was reached',
  interrupted: 'the run was interrupted',
};

/**
 * Playwright reporter that names the tests still running when the whole run
 * is cut short (by `globalTimeout` or an interrupt signal).
 *
 * Playwright never sends onTestEnd for those tests, so the built-in reporters
 * show them only as "did not run". Tracking tests that began but never ended
 * points straight at the tests that were stuck.
 */
class UnfinishedTestsReporter {
  constructor({ log = console.log } = {}) {
    this.log = log;
    this.running = new Map();
  }

  printsToStdio() {
    return true;
  }

  onTestBegin(test) {
    this.running.set(test.id, test);
  }

  onTestEnd(test) {
    this.running.delete(test.id);
  }

  onEnd(result) {
    const reason = STOPPED_STATUSES[result.status];
    if (!reason || this.running.size === 0) {
      return;
    }

    const lines = [...this.running.values()].map((test) => {
      const project = test.parent.project()?.name;
      const { file, line, column } = test.location;
      const location = `${path.relative(process.cwd(), file)}:${line}:${column}`;
      // titlePath() starts with the root, project and file entries; keep the
      // describe blocks and test title.
      const title = test.titlePath().slice(3).join(' › ');
      return `  ${project ? `[${project}] ` : ''}${location} › ${title}`;
    });

    this.log(
      `\nThese ${lines.length} test(s) were still running when ${reason}:\n${lines.join('\n')}\n`,
    );
  }
}

module.exports = UnfinishedTestsReporter;
