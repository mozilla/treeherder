import fetchMock from 'fetch-mock';

import PerfSeriesModel from '../../../ui/models/perfSeries';
import { getApiUrl } from '../../../ui/helpers/url';
import { getProjectUrl } from '../../../ui/helpers/location';

describe('PerfSeriesModel.getJobData', () => {
  const jobDataUrl = getProjectUrl(
    '/performance/job-data/?job_id=1',
    'autoland',
  );
  const getJobData = () =>
    PerfSeriesModel.getJobData('autoland', { job_id: 1 });

  afterEach(() => {
    fetchMock.reset();
  });

  test('returns the perf data of a job, with the summary of each series', async () => {
    fetchMock.get(jobDataUrl, {
      job_id: 1,
      push_id: 10,
      push_timestamp: '2026-12-13T23:37:16',
      revision: '6f1c73095b166b4366204f57b3113d1a57db2bea',
      data: [
        {
          id: 3000514723,
          signature_data: {
            id: 6055516,
            signature_hash: '11f8a0535a20b70d4fd068b7ef2a6c42cbe8fe34',
            framework_id: 18,
            option_collection_hash: '32faaecac742100f7753f0c1d0aa0add01b4046b',
            machine_platform: 'linux2404-64',
            suite: 'clobber',
            should_alert: false,
            lower_is_better: true,
            test: null,
            extra_options: ['mochitest-browser-chrome', 'standalone'],
            measurement_unit: 's',
          },
          value: 0.5,
        },
      ],
    });
    fetchMock.get(getApiUrl('/optioncollectionhash/'), [
      {
        option_collection_hash: '32faaecac742100f7753f0c1d0aa0add01b4046b',
        options: [{ name: 'debug' }],
      },
    ]);

    const { failureStatus, data } = await getJobData();

    expect(failureStatus).toBe(false);
    expect(data.data).toHaveLength(1);
    expect(data.data[0].value).toBe(0.5);
    expect(data.data[0].signature_data).toMatchObject({
      id: 6055516,
      suite: 'clobber',
      frameworkId: 18,
      platform: 'linux2404-64',
      options: ['debug', 'mochitest-browser-chrome', 'standalone'],
      measurementUnit: 's',
    });
  });

  // The API answers 400 for a job that has no perf data.
  test('returns no data, as a loaded result, for a job that has none', async () => {
    fetchMock.get(jobDataUrl, {
      status: 400,
      body: { message: 'No data found for job_id=1' },
    });

    expect(await getJobData()).toEqual({
      failureStatus: false,
      data: { data: [] },
    });
  });

  test('returns no data, as a loaded result, when the list of perf data is empty', async () => {
    fetchMock.get(jobDataUrl, { job_id: 1, data: [] });

    const { failureStatus, data } = await getJobData();

    expect(failureStatus).toBe(false);
    expect(data.data).toEqual([]);
  });

  test('reports a failure when the request fails', async () => {
    fetchMock.get(jobDataUrl, {
      status: 500,
      body: { detail: 'Server error' },
    });

    const { failureStatus } = await getJobData();

    expect(failureStatus).toBe(true);
  });
});
