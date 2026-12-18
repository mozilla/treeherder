import {
  getPerfAnalysisUrl,
  getPerfCompareBaseURL,
  isResourceUsageProfile,
} from '../../../ui/helpers/url';

describe('getPerfCompareBaseURL', () => {
  const args = ['autoland', 'base123', 'autoland', 'new456', 13];

  test('links to the comparison without an alert summary id by default', () => {
    expect(getPerfCompareBaseURL(...args)).toBe(
      'https://perf.compare/compare-results?baseRev=base123&baseRepo=autoland&newRev=new456&newRepo=autoland&framework=13&sort=delta|desc',
    );
  });

  test('adds the alert summary id when given', () => {
    expect(getPerfCompareBaseURL(...args, 47491)).toBe(
      'https://perf.compare/compare-results?baseRev=base123&baseRepo=autoland&newRev=new456&newRepo=autoland&framework=13&alertSummaryId=47491&sort=delta|desc',
    );
  });
});

describe('resource usage profiles', () => {
  test.each([
    'profile_build_resources.json',
    'profile_resource-usage.json',
    'profile_run-task-resource-usage.json',
  ])('recognizes %s and includes the job in its profiler URL', (filename) => {
    const url = `https://example.com/public/${filename}`;
    const job = {
      job_type_name: 'test-linux/opt',
      task_id: 'task-id',
      retry_id: 0,
    };

    expect(isResourceUsageProfile(filename)).toBe(true);
    expect(getPerfAnalysisUrl(url, job)).toBe(
      `https://profiler.firefox.com/from-url/${encodeURIComponent(url)}` +
        `?profileName=${encodeURIComponent('test-linux/opt (task-id.0)')}`,
    );
    expect(getPerfAnalysisUrl(url)).toBe(
      `https://profiler.firefox.com/from-url/${encodeURIComponent(url)}`,
    );
  });

  test('does not classify a test performance profile as a resource profile', () => {
    expect(isResourceUsageProfile('profile_something.json')).toBe(false);
  });
});
