import { render, cleanup, waitFor, fireEvent } from '@testing-library/react';

import AlertTableRow from '../../../../ui/perfherder/alerts/AlertTableRow';
import testAlertSummaries from '../../mock/alert_summaries';
import { thPlatformMap } from '../../../../ui/helpers/constants';
import { alertBackfillResultStatusMap } from '../../../../ui/perfherder/perf-helpers/constants';

const testUser = {
  username: 'mozilla-ldap/test_user@mozilla.com',
  isLoggedIn: true,
  isStaff: true,
  email: 'test_user@mozilla.com',
};
const testAlertSummary = testAlertSummaries[0];
const testAlert = testAlertSummary.alerts[0];
const testAlert2 = testAlertSummaries[1].alerts[0];
const frameworks = [
  {
    id: 1,
    name: 'talos',
  },
  {
    id: 2,
    name: 'build_metrics',
  },
];

const alertTableRowTest = ({
  alert = testAlert,
  tags,
  options,
  noiseProfile,
  lastClickedGraphAlertId = null,
  setLastClickedGraphAlertId = jest.fn(),
} = {}) => {
  if (tags) {
    testAlert.series_signature.tags = [...tags];
  }

  if (options) {
    testAlert.series_signature.extra_options = [...options];
  }

  if (noiseProfile) {
    testAlert.noise_profile = noiseProfile;
  }

  return render(
    <table>
      <tbody>
        <AlertTableRow
          alertSummary={testAlertSummary}
          frameworks={frameworks}
          user={testUser}
          alert={alert}
          updateSelectedAlerts={() => {}}
          selectedAlerts={[{}]}
          updateViewState={() => {}}
          modifyAlert={() => {}}
          lastClickedGraphAlertId={lastClickedGraphAlertId}
          setLastClickedGraphAlertId={setLastClickedGraphAlertId}
        />
      </tbody>
    </table>,
  );
};

afterEach(cleanup);

test('Column contains only suite and test name', async () => {
  const { getByTestId } = alertTableRowTest({ alert: testAlert, tags: false });
  const { suite, test } = testAlert.series_signature;

  const alertTitle = await waitFor(() =>
    getByTestId(`alert ${testAlert.id} title`),
  );

  expect(alertTitle.textContent).toBe(`${suite} ${test}`);
});

test('Duplicated suite and test name appears only once in Test column', async () => {
  const { suite, test } = testAlert.series_signature;
  testAlert.series_signature.suite = 'duplicatedName';
  testAlert.series_signature.test = 'duplicatedName';

  const { getByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: false,
  });

  testAlert.series_signature.suite = suite;
  testAlert.series_signature.test = test;

  const alertTitle = await waitFor(() =>
    getByTestId(`alert ${testAlert.id} title`),
  );

  expect(alertTitle.textContent).toBe('duplicatedName ');
});

test(`Platform column contains alerts's platform`, async () => {
  const { getByTestId, getByText } = alertTableRowTest({
    alert: testAlert,
    tags: false,
  });
  const { machine_platform: platform } = testAlert.series_signature;
  const alertPlatform = await waitFor(() => getByTestId(`alert-platform-icon`));
  fireEvent.mouseOver(alertPlatform);
  const platformDisplayName = await waitFor(() =>
    getByText(thPlatformMap[platform]),
  );
  expect(platformDisplayName).toBeInTheDocument();
});

test("Alert item with no tags or options displays 'No tags or options'", async () => {
  const { getByText } = alertTableRowTest({
    alert: testAlert,
    tags: [''],
    options: [''],
  });

  const message = await waitFor(() => getByText('No tags or options'));
  expect(message).toBeInTheDocument();
});

test('Alert item with 2 tags displays 2 tags', async () => {
  const testTags = ['tag1', 'tag2'];
  const { getAllByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: testTags,
  });

  const tags = await waitFor(() => getAllByTestId(`alert-tag`));

  expect(tags).toHaveLength(testTags.length);
});

test("Alert item with more than 2 tags or options displays '...' button", async () => {
  const testTags = ['tag1', 'tag2', 'tag3'];
  const testOptions = ['option1', 'option2'];
  const { getByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: testTags,
    options: testOptions,
  });

  const showMoreButton = await waitFor(() =>
    getByTestId('show-more-tags-options'),
  );

  expect(showMoreButton.textContent).toBe('...');
});

test("Button '...' displays all the tags for an alert item", async () => {
  const testTags = ['tag1', 'tag2', 'tag3'];
  const { getByTestId, getAllByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: testTags,
  });

  let visibleTags = await waitFor(() => getAllByTestId(`alert-tag`));

  expect(visibleTags).toHaveLength(2);

  const showMoreButton = await waitFor(() =>
    getByTestId('show-more-tags-options'),
  );

  expect(showMoreButton.textContent).toBe('...');

  fireEvent.click(showMoreButton);

  visibleTags = await waitFor(() => getAllByTestId(`alert-tag`));

  expect(visibleTags).toHaveLength(testTags.length);
});

test('Alert item with 2 options displays 2 options', async () => {
  const testOptions = ['option1', 'option2'];
  const { getAllByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: [],
    options: testOptions,
  });

  const options = await waitFor(() => getAllByTestId(`alert-option`));

  expect(options).toHaveLength(testOptions.length);
});

test("Alert item with more than 2 options displays '...' button", async () => {
  const testOptions = ['option1', 'option2', 'option3'];
  const { getByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: false,
    options: testOptions,
  });

  const showMoreButton = await waitFor(() =>
    getByTestId('show-more-tags-options'),
  );

  expect(showMoreButton.textContent).toBe('...');
});

test("Button '...' displays all options for an alert item", async () => {
  const testOptions = ['option1', 'option2', 'option3'];
  const { getByTestId, getAllByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: [],
    options: testOptions,
  });

  let visibleOptions = await waitFor(() => getAllByTestId(`alert-option`));

  expect(visibleOptions).toHaveLength(2);

  const showMoreButton = await waitFor(() =>
    getByTestId('show-more-tags-options'),
  );

  expect(showMoreButton.textContent).toBe('...');

  fireEvent.click(showMoreButton);

  visibleOptions = await waitFor(() => getAllByTestId(`alert-option`));

  expect(visibleOptions).toHaveLength(testOptions.length);
});

test('Duplicated tags and option are displayed only once, options and tags are the same', async () => {
  const testOptions = ['cold', 'live'];
  const testTags = ['cold', 'live'];

  const { getAllByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: testTags,
    options: testOptions,
  });

  const allTagsAndOptions = await waitFor(() =>
    getAllByTestId('alert-tag-and-option'),
  );

  expect(allTagsAndOptions).toHaveLength(2);
});

test('Duplicated tags and option are displayed only once, options and tags have elements in common', async () => {
  const testOptions = ['cold', 'live', 'web'];
  const testTags = ['cold', 'live'];

  const { getByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: testTags,
    options: testOptions,
  });

  const showMoreButton = await waitFor(() =>
    getByTestId('show-more-tags-options'),
  );

  expect(showMoreButton.textContent).toBe('...');

  fireEvent.click(showMoreButton);

  const allTagsAndOptions = await waitFor(() =>
    getByTestId('all-tags-and-options'),
  );

  expect(allTagsAndOptions.children).toHaveLength(3);
});

test('Noise profile N\\A', async () => {
  const { getByText } = alertTableRowTest({
    alert: testAlert,
    tags: [],
    noiseProfile: 'N\\A',
  });

  const message = await waitFor(() => getByText('N\\A'));
  expect(message).toBeInTheDocument();
});

test('Noise profile OK', async () => {
  const noiseProfiles = ['SKEWED', 'OUTLIERS', 'MODAL', 'OK'];
  const noiseProfile =
    noiseProfiles[Math.floor(Math.random() * noiseProfiles.length)];
  const { getByText } = alertTableRowTest({
    alert: testAlert,
    tags: [],
    noiseProfile,
  });

  const message = await waitFor(() => getByText(noiseProfile));
  expect(message).toBeInTheDocument();
});

test('One flame icon for alert magnitude between 100 and 199 percentage', async () => {
  testAlert.is_regression = true;
  testAlert.amount_pct = 143;

  const { getByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: [],
  });

  const flamesIconsList = await waitFor(() => getByTestId('flame-icons'));
  expect(flamesIconsList.children).toHaveLength(1);
});

test('Two flame icons for alert magnitude between 200 and 299 percentage', async () => {
  testAlert.is_regression = true;
  testAlert.amount_pct = 254;

  const { getByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: [],
  });

  const flamesIconsList = await waitFor(() => getByTestId('flame-icons'));
  expect(flamesIconsList.children).toHaveLength(2);
});

test('Three flame icons for alert magnitude of 300 percentage', async () => {
  testAlert.is_regression = true;
  testAlert.amount_pct = 300;

  const { getByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: [],
  });

  const flamesIconsList = await waitFor(() => getByTestId('flame-icons'));
  expect(flamesIconsList.children).toHaveLength(3);
});

test('Three flame icons and a plus icon for alert magnitude over 300 percentage', async () => {
  testAlert.is_regression = true;
  testAlert.amount_pct = 430;

  const { getByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: [],
  });

  const flamesIconsList = await waitFor(() => getByTestId('flame-icons'));
  expect(flamesIconsList.children).toHaveLength(4);
});

test('One green flame icon for alert magnitude equal to 100 percentage and new value equal to 0', async () => {
  testAlert.is_regression = false;
  testAlert.amount_pct = 100;
  testAlert.new_value = 0;

  const { getByTestId } = alertTableRowTest({
    alert: testAlert,
    tags: [],
  });

  const flamesIconsList = await waitFor(() => getByTestId('flame-icons'));
  expect(flamesIconsList.children).toHaveLength(1);
});

test('Documentation link is available for talos framework', async () => {
  const { getByTestId } = alertTableRowTest();
  expect(getByTestId('docs')).toHaveAttribute(
    'href',
    'https://firefox-source-docs.mozilla.org/testing/perfdocs/talos.html#tp5o',
  );
});

test('Documentation link is not available for build_metrics framework', async () => {
  const { queryByTestId } = alertTableRowTest({
    alert: testAlert2,
    tags: false,
  });
  expect(queryByTestId('docs')).toBeNull();
});

test('Chart icon opens the graph link for an alert in a new tab', async () => {
  const { getByLabelText } = alertTableRowTest({
    alert: testAlert,
    tags: false,
  });

  const graphLink = await waitFor(() => getByLabelText('graph-link'));

  expect(graphLink).toBeInTheDocument();
  expect(graphLink).toHaveAttribute(
    'href',
    '/perfherder/graphs?timerange=31536000&series=autoland,1944439,1,1&highlightedToRevision=930f0f51b681aea2a5e915a2770f80a9914ed3df',
  );
  expect(graphLink).toHaveAttribute('target', '_blank');
});

describe('graph link highlight', () => {
  test('graph link is not highlighted when no alert is active', () => {
    const { getByRole } = alertTableRowTest({
      alert: testAlert,
      lastClickedGraphAlertId: null,
    });

    const graphLink = getByRole('link', { name: 'graph-link' });

    expect(graphLink).not.toHaveClass('graph-link-active');
    expect(graphLink).toHaveClass('bg-transparent');
  });

  test('graph link is highlighted when lastClickedGraphAlertId matches', () => {
    const { getByRole } = alertTableRowTest({
      alert: testAlert,
      lastClickedGraphAlertId: testAlert.id,
    });

    const graphLink = getByRole('link', { name: 'graph-link' });

    expect(graphLink).toHaveClass('graph-link-active');
    expect(graphLink).not.toHaveClass('bg-transparent');
  });

  test('graph link is not highlighted when a different alert is active', () => {
    const { getByRole } = alertTableRowTest({
      alert: testAlert,
      lastClickedGraphAlertId: testAlert.id + 1,
    });

    const graphLink = getByRole('link', { name: 'graph-link' });

    expect(graphLink).not.toHaveClass('graph-link-active');
    expect(graphLink).toHaveClass('bg-transparent');
  });

  test('clicking the graph link calls setLastClickedGraphAlertId with the alert id', () => {
    const setLastClickedGraphAlertId = jest.fn();

    const { getByRole } = alertTableRowTest({
      alert: testAlert,
      setLastClickedGraphAlertId,
    });

    const graphLink = getByRole('link', { name: 'graph-link' });

    fireEvent.click(graphLink);

    expect(setLastClickedGraphAlertId).toHaveBeenCalledTimes(1);
    expect(setLastClickedGraphAlertId).toHaveBeenCalledWith(testAlert.id);
  });
});

test.each(['critical', 'subcritical'])(
  'Alert row is marked out when the alert is %s',
  async (severity) => {
    const { findByLabelText } = alertTableRowTest({
      alert: { ...testAlert, severity },
    });

    const row = await findByLabelText('Alert table row');

    expect(row).toHaveClass('alert-row-severe');
  },
);

test('Alert row is not marked out for a normal alert', async () => {
  const { findByLabelText } = alertTableRowTest({
    alert: { ...testAlert, severity: 'normal' },
  });

  const row = await findByLabelText('Alert table row');

  expect(row).not.toHaveClass('alert-row-severe');
});

describe('detection method and confidence', () => {
  const chevronCount = (chevrons, direction = 'up') =>
    chevrons.querySelectorAll(`svg[data-icon="angle-${direction}"]`).length;

  test.each([
    ['high', 'High', 3],
    ['medium', 'Medium', 2],
    ['low', 'Low', 1],
  ])(
    'a %s confidence level is shown as chevrons',
    async (level, text, count) => {
      const { getByTestId } = alertTableRowTest({
        alert: { ...testAlert, confidence_level: level },
        tags: false,
      });

      const chevrons = await waitFor(() => getByTestId('alert-confidence'));
      expect(chevrons).toHaveAttribute('aria-label', `${text} confidence`);
      expect(chevronCount(chevrons)).toBe(count);
      expect(chevronCount(chevrons, 'down')).toBe(0);
    },
  );

  test('a very low confidence level differs from a low one in shape', async () => {
    const { getByTestId } = alertTableRowTest({
      alert: { ...testAlert, confidence_level: 'very low' },
      tags: false,
    });

    const chevrons = await waitFor(() => getByTestId('alert-confidence'));
    expect(chevrons).toHaveAttribute('aria-label', 'Very low confidence');
    expect(chevronCount(chevrons)).toBe(0);
    expect(chevronCount(chevrons, 'down')).toBe(1);
  });

  test('the t-value is only shown in the tooltip', async () => {
    const {
      getByTestId,
      getByText,
      queryByText,
      queryByTestId,
    } = alertTableRowTest({
      alert: {
        ...testAlert,
        t_value: 7.016,
        confidence: null,
        confidence_level: 'high',
        detection_methods: ['ttest'],
      },
      tags: false,
    });

    const chevrons = await waitFor(() => getByTestId('alert-confidence'));
    expect(queryByText('7.02')).not.toBeInTheDocument();
    expect(
      queryByTestId(`alert ${testAlert.id} detection method`).textContent,
    ).toBe('ttest');

    fireEvent.mouseOver(chevrons);
    expect(
      await waitFor(() => getByText('High confidence: 7.02 (ttest)')),
    ).toBeInTheDocument();
  });

  test('the confidence of a detection method is only shown in the tooltip', async () => {
    const { getByTestId, getByText, queryByText } = alertTableRowTest({
      alert: {
        ...testAlert,
        t_value: null,
        confidence: 0.000123,
        confidence_level: 'high',
        detection_methods: ['mwu-strict', 'ttest'],
      },
      tags: false,
    });

    const chevrons = await waitFor(() => getByTestId('alert-confidence'));
    expect(queryByText('0.00012')).not.toBeInTheDocument();
    expect(
      getByTestId(`alert ${testAlert.id} detection method`).textContent,
    ).toBe('mwu-strict, ttest');

    fireEvent.mouseOver(chevrons);
    expect(
      await waitFor(() => getByText('High confidence: 0.00012 (mwu-strict)')),
    ).toBeInTheDocument();
  });

  test('an alert without a confidence level gets a dash', async () => {
    const { getByTestId, getByText } = alertTableRowTest({
      alert: {
        ...testAlert,
        t_value: null,
        confidence: 0.5,
        confidence_level: null,
        detection_methods: ['step'],
      },
      tags: false,
    });

    const chevrons = await waitFor(() => getByTestId('alert-confidence'));
    expect(chevronCount(chevrons)).toBe(0);
    expect(
      chevrons.querySelector('svg[data-icon="minus"]'),
    ).toBeInTheDocument();

    // the value it does have is still there to read
    fireEvent.mouseOver(chevrons);
    expect(
      await waitFor(() => getByText('Unknown confidence: 0.5 (step)')),
    ).toBeInTheDocument();
  });

  test('a manually created alert has no chevrons', async () => {
    const { queryByTestId, getByTitle } = alertTableRowTest({
      alert: { ...testAlert, manually_created: true, confidence_level: null },
      tags: false,
    });

    expect(
      await waitFor(() => getByTitle('Alert created by a Sheriff')),
    ).toBeInTheDocument();
    expect(queryByTestId('alert-confidence')).not.toBeInTheDocument();
  });
});

describe('detected push revision', () => {
  const alertWithBackfill = (backfillOverrides = {}) => ({
    ...testAlert,
    backfill_record: {
      status: alertBackfillResultStatusMap.successful,
      total_backfills_successful: 2,
      ...backfillOverrides,
    },
  });

  test('renders the suggested culprit revision, styled italic/muted/small', async () => {
    const revision = 'a1b2c3d4e5f6';
    const { getByText } = alertTableRowTest({
      alert: alertWithBackfill({ detected_push_revision: revision }),
      tags: false,
    });

    const revisionEl = await waitFor(() =>
      getByText(`Suggested culprit: ${revision}`),
    );
    expect(revisionEl).toBeInTheDocument();
    expect(revisionEl).toHaveClass('fst-italic');
    expect(revisionEl).toHaveClass('text-muted');
    expect(revisionEl).toHaveClass('small');
  });

  test('truncates the suggested culprit revision to 12 characters', async () => {
    const revision = 'abcdef0123456789abcdef0123456789abcdef01'; // 40-char sha
    const { getByText, queryByText } = alertTableRowTest({
      alert: alertWithBackfill({ detected_push_revision: revision }),
      tags: false,
    });

    const revisionEl = await waitFor(() =>
      getByText(`Suggested culprit: ${revision.slice(0, 12)}`),
    );
    expect(revisionEl).toBeInTheDocument();
    // the full, untruncated revision is not shown
    expect(queryByText(`Suggested culprit: ${revision}`)).toBeNull();
  });

  test('does not render the revision span when detected_push_revision is absent', async () => {
    const alert = alertWithBackfill(); // backfill record present, but no detected push
    const { container, getByTestId } = alertTableRowTest({
      alert,
      tags: false,
    });

    // the Sherlock icon still renders (backfill_record is present)...
    await waitFor(() => getByTestId(`alert ${alert.id} sherlock icon`));
    // ...but the styled detected-push revision span does not
    expect(
      container.querySelector('[data-testid$="suggested-culprit"]'),
    ).toBeNull();
  });

  test('renders the failed backfill jobs count', async () => {
    const { getByText } = alertTableRowTest({
      alert: alertWithBackfill({ failed_jobs_count: 3 }),
      tags: false,
    });

    expect(await waitFor(() => getByText('Failed jobs: 3'))).toBeInTheDocument();
  });

  test('does not render the failed jobs count when nothing failed', async () => {
    const alert = alertWithBackfill({ failed_jobs_count: 0 });
    const { queryByTestId, getByTestId } = alertTableRowTest({
      alert,
      tags: false,
    });

    await waitFor(() => getByTestId(`alert ${alert.id} sherlock icon`));
    expect(queryByTestId('failed-backfill-jobs')).toBeNull();
  });

  test('renders the Validated badge when the backfill record is validated', async () => {
    const alert = alertWithBackfill({ validated: true });
    const { getByTestId } = alertTableRowTest({ alert, tags: false });

    const badge = await waitFor(() =>
      getByTestId(`alert ${alert.id} validated badge`),
    );
    expect(badge).toHaveTextContent('Sherlock Validated');
  });

  test('does not render the Validated badge when not validated', async () => {
    const alert = alertWithBackfill({ validated: false });
    const { getByTestId, queryByTestId } = alertTableRowTest({
      alert,
      tags: false,
    });

    await waitFor(() => getByTestId(`alert ${alert.id} sherlock icon`));
    expect(queryByTestId(`alert ${alert.id} validated badge`)).toBeNull();
  });

  test('renders the bisection badge when needs_bisection is true', async () => {
    const alert = alertWithBackfill({
      detected_push_revision: 'a1b2c3d4e5f6',
      needs_bisection: true,
    });
    const { getByTestId } = alertTableRowTest({ alert, tags: false });

    const badge = await waitFor(() =>
      getByTestId(`alert ${alert.id} bisection badge`),
    );
    expect(badge).toHaveTextContent('bisection');
  });

  test('does not render the bisection badge when needs_bisection is false', async () => {
    const alert = alertWithBackfill({
      detected_push_revision: 'a1b2c3d4e5f6',
      needs_bisection: false,
    });
    const { getByTestId, queryByTestId } = alertTableRowTest({
      alert,
      tags: false,
    });

    await waitFor(() => getByTestId(`alert ${alert.id} sherlock icon`));
    expect(queryByTestId(`alert ${alert.id} bisection badge`)).toBeNull();
  });

  test('renders the Sherlock in progress badge when backfill is in progress', async () => {
    const alert = alertWithBackfill({ in_progress: true });
    const { getByTestId } = alertTableRowTest({ alert, tags: false });

    const badge = await waitFor(() =>
      getByTestId(`alert ${alert.id} sherlock in-progress badge`),
    );
    expect(badge).toHaveTextContent('Sherlock in progress');
  });

  test('does not render the Sherlock in progress badge when backfill is not in progress', async () => {
    const alert = alertWithBackfill({ in_progress: false });
    const { getByTestId, queryByTestId } = alertTableRowTest({
      alert,
      tags: false,
    });

    await waitFor(() => getByTestId(`alert ${alert.id} sherlock icon`));
    expect(
      queryByTestId(`alert ${alert.id} sherlock in-progress badge`),
    ).toBeNull();
  });
});
