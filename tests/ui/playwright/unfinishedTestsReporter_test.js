import path from 'path';

import UnfinishedTestsReporter from '../integration/reporters/unfinishedTestsReporter';

const fakeTest = (id, titles, { project = 'firefox', line = 10 } = {}) => ({
  id,
  location: {
    file: path.join(process.cwd(), 'tests/ui/integration/example.spec.js'),
    line,
    column: 3,
  },
  parent: { project: () => (project ? { name: project } : undefined) },
  titlePath: () => ['', project || '', 'example.spec.js', ...titles],
});

describe('UnfinishedTestsReporter', () => {
  let log;
  let reporter;

  beforeEach(() => {
    log = jest.fn();
    reporter = new UnfinishedTestsReporter({ log });
  });

  it('lists tests that began but never ended when the global timeout hits', () => {
    const finished = fakeTest('a', ['Suite', 'finishes']);
    const stuck = fakeTest('b', ['Suite', 'Nested', 'hangs'], { line: 42 });

    reporter.onTestBegin(finished);
    reporter.onTestBegin(stuck);
    reporter.onTestEnd(finished);
    reporter.onEnd({ status: 'timedout' });

    expect(log).toHaveBeenCalledTimes(1);
    const output = log.mock.calls[0][0];
    expect(output).toContain(
      '1 test(s) were still running when the global timeout was reached',
    );
    expect(output).toContain(
      '[firefox] tests/ui/integration/example.spec.js:42:3 › Suite › Nested › hangs',
    );
    expect(output).not.toContain('finishes');
  });

  it('names the interrupt as the reason when the run is interrupted', () => {
    reporter.onTestBegin(fakeTest('a', ['Suite', 'hangs']));
    reporter.onEnd({ status: 'interrupted' });

    expect(log.mock.calls[0][0]).toContain(
      'still running when the run was interrupted',
    );
  });

  it('omits the project prefix when a test has no project', () => {
    reporter.onTestBegin(fakeTest('a', ['hangs'], { project: null }));
    reporter.onEnd({ status: 'timedout' });

    expect(log.mock.calls[0][0]).toContain(
      '\n  tests/ui/integration/example.spec.js:10:3 › hangs',
    );
  });

  it('tracks a retried test until its final attempt ends', () => {
    const test = fakeTest('a', ['Suite', 'flaky']);

    reporter.onTestBegin(test);
    reporter.onTestEnd(test);
    reporter.onTestBegin(test);
    reporter.onEnd({ status: 'timedout' });

    expect(log.mock.calls[0][0]).toContain('Suite › flaky');
  });

  it.each(['passed', 'failed'])(
    'prints nothing when the run ends with status %s',
    (status) => {
      reporter.onTestBegin(fakeTest('a', ['Suite', 'hangs']));
      reporter.onEnd({ status });

      expect(log).not.toHaveBeenCalled();
    },
  );

  it('prints nothing on a timeout when no test was running', () => {
    const test = fakeTest('a', ['Suite', 'done']);
    reporter.onTestBegin(test);
    reporter.onTestEnd(test);
    reporter.onEnd({ status: 'timedout' });

    expect(log).not.toHaveBeenCalled();
  });
});
