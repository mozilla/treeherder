// disabling due to a new bug with this rule: https://github.com/eslint/eslint/issues/12117
/* eslint-disable no-unused-vars */
import React, { useState } from 'react';
import { Row, Col } from 'react-bootstrap';
import PropTypes from 'prop-types';
import flatMap from 'lodash/flatMap';
import {
  VictoryBar,
  VictoryChart,
  VictoryLine,
  VictoryAxis,
  VictoryBrushContainer,
  VictoryLabel,
  VictoryScatter,
  createContainer,
  VictoryTooltip,
} from 'victory';

import dayjs from '../../helpers/dayjs';
import { abbreviatedNumber } from '../perf-helpers/helpers';

import TableView from './TableView';
import GraphTooltip from './GraphTooltip';
import MissingJobTooltip from './MissingJobTooltip';

const DOT_SIZE = 5;
const CHART_WIDTH = 1350;

const VictoryZoomSelectionContainer = createContainer('zoom', 'selection');

export const BACKFILL_HOVER_TEXT = 'Backfilling: jobs are queued or running';

const BACKFILL_LABEL_WIDTH = 100;
const BACKFILL_LABEL_HEIGHT = 22;

// All backfill boxes, drawn by one chart layer that is always present (so
// adding or removing a box does not change the chart's children and Victory
// does not rebuild the large scatter layers). Boxes are clipped to the plot,
// and the "backfilling..." hover label is kept inside the visible part.
export const BackfillBoxes = ({ scale, boxes = [] }) => {
  const [hovered, setHovered] = useState(null);
  if (!scale || !boxes.length) return null;

  const [xA, xB] = scale.x.range();
  const [yA, yB] = scale.y.range();
  const left = Math.min(xA, xB);
  const right = Math.max(xA, xB);
  const top = Math.min(yA, yB);
  const bottom = Math.max(yA, yB);
  const clampX = (value) => Math.min(Math.max(value, left), right);

  return (
    <g data-testid="backfill-layer">
      {boxes.map((box) => {
        const rawStart = scale.x(box.x0);
        const rawEnd = scale.x(box.x1);
        if (rawEnd < left || rawStart > right) return null; // zoomed out of view
        const start = clampX(rawStart);
        const end = clampX(rawEnd);
        const width = Math.max(end - start, 2);
        const labelX = Math.min(
          Math.max((start + end) / 2, left + BACKFILL_LABEL_WIDTH / 2),
          right - BACKFILL_LABEL_WIDTH / 2,
        );
        const labelY = top + 28;
        return (
          <g
            key={box.key}
            data-testid="backfill-box"
            onMouseEnter={() => setHovered(box.key)}
            onMouseLeave={() => setHovered(null)}
          >
            <title>{BACKFILL_HOVER_TEXT}</title>
            <rect
              x={start}
              y={top}
              width={width}
              height={bottom - top}
              fill="red"
              fillOpacity={0.12}
            />
            {rawStart >= left && (
              <line x1={start} x2={start} y1={top} y2={bottom} stroke="red" strokeWidth={1.5} />
            )}
            {rawEnd <= right && (
              <line x1={end} x2={end} y1={top} y2={bottom} stroke="red" strokeWidth={1.5} />
            )}
            {hovered === box.key && (
              <g pointerEvents="none">
                <rect
                  x={labelX - BACKFILL_LABEL_WIDTH / 2}
                  y={labelY - BACKFILL_LABEL_HEIGHT / 2}
                  width={BACKFILL_LABEL_WIDTH}
                  height={BACKFILL_LABEL_HEIGHT}
                  rx={4}
                  fill="white"
                  stroke="red"
                  strokeWidth={1}
                />
                <text
                  x={labelX}
                  y={labelY}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="black"
                  fontSize={13}
                  fontWeight="bold"
                >
                  backfilling...
                </text>
              </g>
            )}
          </g>
        );
      })}
    </g>
  );
};

// A point in the middle of the visible (zoomed) range of the chart.
export const backfillAnchor = (zoom, zoomDomain) => {
  const [x0, x1] = zoom?.x || [zoomDomain.minX, zoomDomain.maxX];
  const [y0, y1] = zoom?.y || [zoomDomain.minY, zoomDomain.maxY];
  return {
    x: new Date((Number(x0) + Number(x1)) / 2),
    y: (Number(y0) + Number(y1)) / 2,
  };
};

class GraphsContainer extends React.Component {
  infraChangeColor = '#d19900';

  constructor(props) {
    super(props);
    this.leftChartPadding = 25;
    this.rightChartPadding = 10;
    this.initialRuns = {};
    const testData = props.testData || [];
    const scatterPlotData = flatMap(testData, (item) =>
      item.visible ? item.data : [],
    );
    this.hasVisibleData = scatterPlotData.length > 0;
    const scatterPlotMap = scatterPlotData.reduce((acc, datum) => {
      if (datum?.dataPointId != null) acc[datum.dataPointId] = datum;
      return acc;
    }, {});
    const infraAffectedData = this.computeInfraAffectedData(
      scatterPlotData, 
      props.changelogData
    );
    const zoomDomain = this.initZoomDomain(scatterPlotData);
    this.state = {
      highlights: [],
      highlightCommonAlertsData: [],
      scatterPlotData,
      scatterPlotMap,
      infraAffectedData,
      zoomDomain,
      width: window.innerWidth,
      hoverId: null,
      lockedId: null,
      hoverMissingDatum: null,
      lockedMissingDatum: null,
    };
  }

  componentDidMount() {
    const { selectedDataPoint } = this.props;
    this.addHighlights();
    this.buildInitialRunsCache();
    if (selectedDataPoint) {
      this.verifySelectedDataPoint();
    }
    window.addEventListener('resize', this.handleResize);
  }

  componentWillUnmount() {
    window.removeEventListener('resize', this.handleResize);
  }

  handleResize = () => {
    this.setState((prevState) => ({
      width: window.innerWidth,
      zoomDomain: this.initZoomDomain(prevState.scatterPlotData),
    }));
  };

  componentDidUpdate(prevProps) {
    const {
      highlightAlerts,
      highlightCommonAlerts,
      highlightChangelogData,
      highlightedRevisions,
      showMissingJobs,
      testData,
      changelogData,
      timeRange,
      selectedDataPoint,
    } = this.props;

    if (
      prevProps.highlightAlerts !== highlightAlerts ||
      prevProps.highlightCommonAlerts !== highlightCommonAlerts ||
      prevProps.highlightChangelogData !== highlightChangelogData ||
      prevProps.highlightedRevisions !== highlightedRevisions ||
      prevProps.showMissingJobs !== showMissingJobs
    ) {
      this.addHighlights();
    }

    if (prevProps.showMissingJobs && !showMissingJobs) {
      this.clearMissingLock();
    }

    if (prevProps.testData !== testData) {
      this.updateGraphs();
    }

    if (prevProps.changelogData !== changelogData) {
      this.setState((state) => ({
        infraAffectedData: this.computeInfraAffectedData(state.scatterPlotData, changelogData),
      }));
    }

    if (prevProps.timeRange !== timeRange) {
      this.clearLock();
    }

    if (prevProps.selectedDataPoint !== selectedDataPoint) {
      this.verifySelectedDataPoint();
    }
  }

  buildInitialRunsCache = () => {
    const initialRuns = {};

    for (const series of this.props.testData) {
      const signatureId = series.signature_id;

      if (!initialRuns[signatureId]) {
        initialRuns[signatureId] = {};
      }

      const signatureRuns = initialRuns[signatureId];

      for (const point of series.data) {
        if (!point.pushId || !point.retrigger_time) {
          continue;
        }

        const time = new Date(point.retrigger_time).getTime();

        if (Number.isNaN(time)) {
          continue;
        }

        const pushId = point.pushId;

        if (!signatureRuns[pushId]) {
          signatureRuns[pushId] = {
            firstDataPointId: point.dataPointId,
            firstTimestamp: time,
            retriggerCount: 1,
          };
          continue;
        }

        const pushData = signatureRuns[pushId];

        pushData.retriggerCount += 1;

        if (time < pushData.firstTimestamp) {
          pushData.firstTimestamp = time;
          pushData.firstDataPointId = point.dataPointId;
        }
      }
    }

    this.initialRuns = initialRuns;
  };

  isInitialWithRetriggers = (datum) => {
    if (!datum?.signature_id || !datum?.pushId) {
      return false;
    }

    const signatureRuns = this.initialRuns?.[datum.signature_id];

    if (!signatureRuns) {
      return false;
    }

    const pushData = signatureRuns[datum.pushId];

    if (!pushData) {
      return false;
    }

    return (
      pushData.retriggerCount > 1 &&
      pushData.firstDataPointId === datum.dataPointId
    );
  };

  // limits for the zoomDomain of VictoryChart
  initZoomDomain = (plotData) => {
    const minDomainY = this.getMinY(plotData);
    const maxDomainY = this.getMaxY(plotData);
    // zoom domain padding is the space between the lowest/highest datapoint
    // and the top/bottom limits of the zoom domain. The minimum value is 100
    // as this is the top victory graph behavior
    let zoomDomPadd;
    if (minDomainY !== maxDomainY) {
      zoomDomPadd = (maxDomainY - minDomainY) / 1.8;
    } else {
      zoomDomPadd = 100;
    }
    const minY = minDomainY - zoomDomPadd < 0 ? 0 : minDomainY - zoomDomPadd;
    const maxY = maxDomainY + zoomDomPadd;

    // By default, Victory chart will place dots at the very ends of the graphs, which
    // cuts them off. This code takes into account the data and dot size to compute
    // a domain that will ensure the dots are all charted within view.
    //
    // Note that the domainPadding provided by Victory pads the data incorrectly, and
    // skews the positioning of the graph.
    const unpaddedMinX = this.getMinX(plotData);
    const unpaddedMaxX = this.getMaxX(plotData);

    const paddingInMilliseconds =
      // Figure out the length of the graph in Milliseconds.
      (Number(unpaddedMaxX) - Number(unpaddedMinX)) *
      // Multiply by the ratio of 1 dot in terms of the width of the chart. The 1.4
      // factor is used here since this is done once for each dot, and the factor
      // needs to be increased to fully show the dot on the screen. This number
      // was determined visually.
      ((DOT_SIZE * 1.4) / CHART_WIDTH);

    // Adjust the date by performing arithmetic on the milliseconds.
    const minX = new Date(Number(unpaddedMinX) - paddingInMilliseconds);
    const maxX = new Date(Number(unpaddedMaxX) + paddingInMilliseconds);

    return { minX, maxX, minY, maxY };
  };

  updateZoomDomain = (plotData) => {
    return this.initZoomDomain(plotData);
  };

  verifySelectedDataPoint = () => {
    const { selectedDataPoint, testData, updateStateParams } = this.props;

    if (!selectedDataPoint || selectedDataPoint.dataPointId == null) return;

    const allPoints = (testData || []).flatMap((s) =>
      Array.isArray(s?.data) ? s.data : [],
    );

    const found = allPoints.find(
      (d) => d?.dataPointId === selectedDataPoint.dataPointId,
    );

    if (found) {
      this.setState({ lockedId: selectedDataPoint.dataPointId });
      return;
    }

    // Restore a locked missing-data tooltip when the user navigates back via URL.
    const allMissing = (testData || []).flatMap((series) =>
      Array.isArray(series?.missingData) ? series.missingData : [],
    );

    const foundMissing = allMissing.find(
      (missingDatum) =>
        missingDatum.signature_id === selectedDataPoint.signature_id &&
        missingDatum.pushId === selectedDataPoint.dataPointId,
    );

    if (foundMissing) {
      this.setState({ lockedMissingDatum: foundMissing, lockedId: null });
    } else {
      updateStateParams({
        errorMessages: [
          "This datapoint can't be found for the specified date range.",
        ],
      });
    }
  };

  computeInfraAffectedData = (scatterPlotData, changelogData = []) => {
      const rawInfraData = [];
      const markDataPoints = 5;
      
      changelogData.forEach((data) =>
        scatterPlotData.some((dataPoint, index) => {
          const affectedData = dataPoint.x > data.date;
          if (affectedData) {
            rawInfraData.push(
              scatterPlotData.slice(index, index + markDataPoints),
            );
          }
          return affectedData;
        }),
      );

      return new Set(
        flatMap(rawInfraData).map((item) => item.revision),
      );
    };

  updateGraphs = () => {
    const { testData, changelogData, updateStateParams, visibilityChanged } = this.props;
    let { zoomDomain } = this.state;
    const scatterPlotData = testData.flatMap((item) =>
      item.visible ? item.data : [],
    );
    const scatterPlotMap = scatterPlotData.reduce((acc, datum) => {
      if (datum?.dataPointId != null) acc[datum.dataPointId] = datum;
      return acc;
    }, {});
    const infraAffectedData = this.computeInfraAffectedData(
      scatterPlotData, 
      changelogData
    );
    this.addHighlights();
    this.buildInitialRunsCache();
    if (scatterPlotData.length) {
      zoomDomain = this.updateZoomDomain(scatterPlotData);
    }
    this.hasVisibleData = scatterPlotData.length > 0;
    this.setState({
      scatterPlotData,
      scatterPlotMap,
      infraAffectedData,
      zoomDomain,
    });

    if (!visibilityChanged) {
      updateStateParams({ zoom: {} });
    }
  };

  addHighlights = () => {
    const {
      testData,
      highlightAlerts,
      highlightCommonAlerts,
      highlightedRevisions,
      showMissingJobs,
    } = this.props;
    let highlights = [];
    let highlightCommonAlertsData = [];

    for (const series of testData) {
      if (!series.visible) {
        continue;
      }

      if (highlightAlerts) {
        const dataPoints = series.data.filter((item) => item.alertSummary);
        highlights = [...highlights, ...dataPoints];
      }

      if (highlightCommonAlerts) {
        const dataPoints = series.data.filter(
          (item) => item.commonAlert && !item.alertSummary,
        );
        highlightCommonAlertsData = [
          ...highlightCommonAlertsData,
          ...dataPoints,
        ];

        if (series.missingData) {
          const missingPoints = series.missingData.filter(
            (item) => item.commonAlert,
          );
          highlightCommonAlertsData = [
            ...highlightCommonAlertsData,
            ...missingPoints,
          ];
        }
      }

      for (const rev of highlightedRevisions) {
        if (!rev) {
          continue;
        }
        // in case people are still using 12 character sha
        const dataPoint = series.data.find(
          (item) => item.revision.indexOf(rev) !== -1,
        );

        if (dataPoint) {
          highlights.push(dataPoint);
        }

        if (showMissingJobs && series.missingData) {
          const missingPoint = series.missingData.find(
            (item) => item.revision?.includes(rev),
          );
          if (missingPoint) {
            highlights.push(missingPoint);
          }
        }
      }
    }
    this.setState({ highlights, highlightCommonAlertsData });
  };

  // The Victory library doesn't provide a way of dynamically setting the left
  // padding for the y axis tick labels, so this is a workaround (setting state
  // doesn't work with this callback, which is why a class property is used instead)
  setLeftPadding = (tick, _index, ticks) => {
    const formattedNumber = abbreviatedNumber(tick).toString();
    const highestTick = abbreviatedNumber(ticks[ticks.length - 1]).toString();
    const newLeftPadding = highestTick.length * 8 + 16;
    this.leftChartPadding =
      this.leftChartPadding > newLeftPadding
        ? this.leftChartPadding
        : newLeftPadding;

    return formattedNumber.toUpperCase();
  };

  setRightPadding = (tick, _index, ticks) => {
    const highestTick = ticks[ticks.length - 1].toString();
    const newRightPadding = highestTick.length / 2;
    this.rightChartPadding =
      this.rightChartPadding > newRightPadding
        ? this.rightChartPadding
        : newRightPadding;
    return this.checkDate(tick);
  };

  checkDate = (x) => {
    return this.hasVisibleData
      ? dayjs.utc(x).format('MMM DD')
      : dayjs.utc().format('MMM DD');
  };

  computeYAxisLabel = () => {
    const { measurementUnits } = this.props;

    if (measurementUnits && measurementUnits.size === 1) {
      return [...measurementUnits][0];
    }
    return null;
  };

  clearLock = () => {
    this.setState({ lockedId: null });
    this.props.updateStateParams?.({ selectedDataPoint: null });
  };

  clearMissingLock = () => {
    this.setState({ lockedMissingDatum: null });
    this.props.updateStateParams?.({ selectedDataPoint: null });
  };

  // color is [cssClassName, hexValue]; index 1 is the hex value used for SVG.
  _getMissingDatumColor(datum) {
    return (
      this.props.testData.find((series) => series.signature_id === datum?.signature_id)
        ?.color[1] ?? '#888'
    );
  }

  // Renders a semi-transparent filled ring around a missing-data dot to indicate
  // hover or locked state, matching the colour of its parent series.
  renderMissingHighlightRing(datum, locked) {
    const color = this._getMissingDatumColor(datum);
    return (
      <VictoryScatter
        name={locked ? 'lock-missing-ring' : 'hover-missing-ring'}
        data={[datum]}
        size={() => DOT_SIZE}
        symbol="circle"
        groupComponent={<g pointerEvents="none" />}
        style={{
          data: {
            pointerEvents: 'none',
            fill: color,
            stroke: color,
            strokeOpacity: 0.3,
            strokeWidth: 12,
          },
        }}
      />
    );
  }

  // Renders an invisible scatter point on top of a missing-data dot that owns the
  // VictoryTooltip. Kept separate from the visible dot so Victory's tooltip portal
  // renders above all other chart layers.
  renderMissingTooltipLayer(datum, locked) {
    const { width } = this.state;
    const color = this._getMissingDatumColor(datum);
    return (
      <VictoryScatter
        name={locked ? 'lock-missing-layer' : 'hover-missing-layer'}
        data={[datum]}
        size={() => DOT_SIZE}
        symbol="circle"
        groupComponent={<g pointerEvents="none" />}
        style={{
          data: {
            pointerEvents: 'none',
            fill: 'transparent',
            stroke: color,
            strokeWidth: 2,
            strokeDasharray: '2,2',
            opacity: 0.7,
          },
        }}
        labels={() => ' '}
        labelComponent={
          <VictoryTooltip
            active
            renderInPortal
            activateData={false}
            pointerLength={0}
            flyoutStyle={{ pointerEvents: 'none' }}
            style={{ pointerEvents: 'none' }}
            flyoutComponent={
              <MissingJobTooltip
                lockTooltip={locked}
                closeTooltip={locked ? this.clearMissingLock : () => this.setState({ hoverMissingDatum: null })}
                windowWidth={width}
                testData={this.props.testData}
                user={this.props.user}
                projects={this.props.projects}
                sharedBackfills={this.props.sharedBackfills}
                datum={datum}
              />
            }
          />
        }
      />
    );
  }

  updateZoom = (zoom) => {
    const { lockedId } = this.state;
    const { updateStateParams } = this.props;

    if (lockedId) {
      this.clearLock();
    }
    updateStateParams({ zoom });
  };

  // helper functions that allow the zoom domain to be tuned correctly
  getMinX = (data) => {
    return data.reduce((min, p) => (p.x < min ? p.x : min), data[0].x);
  };

  getMaxX = (data) => {
    // Due to Bug 1676498 some data points can appear in the future. Guard against
    // this by accepting dates in the future.
    return data.reduce((max, p) => (p.x > max ? p.x : max), new Date());
  };

  getMinY = (data) => {
    return data.reduce((min, p) => (p.y < min ? p.y : min), data[0].y);
  };

  getMaxY = (data) => {
    return data.reduce((max, p) => (p.y > max ? p.y : max), data[0].y);
  };

  render() {
    const {
      testData = [],
      changelogData = [],
      showTable,
      zoom = {},
      highlightedRevisions = ['', ''],
      highlightedToRevision = '',
      highlightChangelogData,
      highlightCommonAlerts,
      highlightInitialDataPoints,
      showMissingJobs,
      backfillBoxes = [],
    } = this.props;
    const {
      highlights,
      highlightCommonAlertsData,
      zoomDomain,
      width,
      scatterPlotData,
      infraAffectedData,
      hoverMissingDatum,
      lockedMissingDatum,
    } = this.state;

    const hoverDatum = this.state.hoverId ? this.state.scatterPlotMap[this.state.hoverId] : null;
    const lockedDatum = this.state.lockedId ? this.state.scatterPlotMap[this.state.lockedId] : null;

    const yAxisLabel = this.computeYAxisLabel();
    const positionedTick = <VictoryLabel dx={-2} />;
    const positionedLabel = <VictoryLabel dy={24} />;

    const highlightPoints = !!highlights.length;

    const hasHighlightedRevision = (point) =>
      highlightedRevisions.find((rev) => point.revision.indexOf(rev) !== -1);

    const axisStyle = {
      grid: { stroke: 'lightgray', strokeWidth: 0.5 },
      tickLabels: { fontSize: 13 },
    };

    const chartPadding = {
      top: 10,
      left: this.leftChartPadding,
      right: this.rightChartPadding,
      bottom: 50,
    };

    return (
      <span data-testid="graphContainer">
        {!showTable && (
          <React.Fragment>
            <Row>
              <Col className="p-0 col-md-auto">
                <VictoryChart
                  padding={chartPadding}
                  width={CHART_WIDTH}
                  height={150}
                  style={{ parent: { maxHeight: '150px', maxWidth: '1350px' } }}
                  scale={{ x: 'time', y: 'linear' }}
                  domainPadding={{ y: 30 }}
                  minDomain={{ x: zoomDomain.minX, y: zoomDomain.minY }}
                  maxDomain={{ x: zoomDomain.maxX, y: zoomDomain.maxY }}
                  containerComponent={
                    <VictoryBrushContainer
                      brushDomain={zoom}
                      onBrushDomainChange={this.updateZoom}
                    />
                  }
                >
                  <VictoryAxis
                    dependentAxis
                    tickCount={4}
                    style={axisStyle}
                    tickFormat={this.setLeftPadding}
                    tickLabelComponent={positionedTick}
                    axisLabelComponent={positionedLabel}
                    label={yAxisLabel}
                  />
                  <VictoryAxis
                    tickCount={10}
                    tickFormat={(x) => this.checkDate(x)}
                    style={axisStyle}
                  />
                  {testData.map((item) => (
                    <VictoryLine
                      key={item.name}
                      data={item.visible ? item.data : []}
                      style={{
                        data: { stroke: item.color[1] },
                      }}
                    />
                  ))}
                </VictoryChart>
              </Col>
            </Row>

            <Row>
              <Col className="p-0 col-md-auto">
                <VictoryChart
                  padding={chartPadding}
                  width={1350}
                  height={400}
                  style={{ parent: { maxHeight: '400px', maxWidth: '1350px' } }}
                  scale={{ x: 'time', y: 'linear' }}
                  domainPadding={{ y: 40 }}
                  minDomain={{ x: zoomDomain.minX, y: zoomDomain.minY }}
                  maxDomain={{ x: zoomDomain.maxX, y: zoomDomain.maxY }}
                  containerComponent={
                    <VictoryZoomSelectionContainer
                      zoomDomain={zoom}
                      onZoomDomainChange={this.updateZoom}
                      onSelection={(_points, bounds) => this.updateZoom(bounds)}
                      allowPan={false}
                      allowZoom
                    />
                  }
                >
                  <VictoryScatter
                    key="backfill-layer"
                    name="backfill-layer"
                    // One anchor point; the data component ignores it and
                    // draws every box from the chart scale. Victory drops
                    // points outside the visible domain, so it stays in the
                    // middle of the zoomed range.
                    data={[backfillAnchor(zoom, zoomDomain)]}
                    dataComponent={<BackfillBoxes boxes={backfillBoxes} />}
                  />
                  {highlights.length > 0 &&
                    highlights.map((item) => (
                      <VictoryLine
                        key={item}
                        style={{
                          data: {
                            stroke: 'gray',
                            strokeWidth:
                              item.revision === highlightedToRevision ? 2 : 1,
                          },
                        }}
                        x={() => item.x}
                      />
                    ))}

                  {highlightCommonAlerts &&
                    highlightCommonAlertsData.length > 0 &&
                    highlightCommonAlertsData.map((item) => (
                      <VictoryLine
                        key={item}
                        style={{
                          data: {
                            stroke: 'gray',
                            strokeWidth: 1,
                            strokeDasharray: '5',
                          },
                        }}
                        x={() => item.x}
                      />
                    ))}

                  {highlightChangelogData && changelogData.length > 0 && (
                    <VictoryBar
                      key="changelog"
                      data={changelogData.map((i) => ({
                        x: i.date,
                        y: zoomDomain.maxY,
                        label: i.description,
                      }))}
                      labels={({ datum }) => datum.label}
                      labelComponent={
                        <VictoryTooltip renderInPortal pointerLength={6} />
                      }
                      style={{
                        data: { fill: this.infraChangeColor, width: 1 },
                      }}
                      events={[
                        {
                          target: 'data',
                          eventHandlers: {
                            onMouseOver: () => {
                              return [
                                {
                                  target: 'data',
                                  mutation: () => ({
                                    style: {
                                      fill: this.infraChangeColor,
                                      width: 3,
                                    },
                                  }),
                                },
                                {
                                  target: 'labels',
                                  mutation: () => ({
                                    active: true,
                                    y: 150,
                                  }),
                                },
                              ];
                            },
                            onMouseOut: () => {
                              return [
                                {
                                  target: 'data',
                                  mutation: () => ({
                                    style: {
                                      fill: this.infraChangeColor,
                                      width: 2,
                                    },
                                  }),
                                },
                                {
                                  target: 'labels',
                                  mutation: () => ({ active: false }),
                                },
                              ];
                            },
                          },
                        },
                      ]}
                    />
                  )}

                  {highlightInitialDataPoints && (
                    <VictoryScatter
                      name="retrigger-ring"
                      data={scatterPlotData.filter((d) =>
                        this.isInitialWithRetriggers(d),
                      )}
                      size={() => DOT_SIZE + 3}
                      style={{
                        data: {
                          fill: 'transparent',
                          stroke: ({ datum }) => datum.z,
                          strokeWidth: 2,
                        },
                      }}
                    />
                  )}

                  {showMissingJobs &&
                    testData.map((series) => {
                      if (
                        !series.visible ||
                        !series.missingData ||
                        series.missingData.length === 0
                      )
                        return null;
                      // color is [cssClassName, hexValue]; index 1 is the hex for SVG stroke.
                      const seriesColor = series.color[1];
                      return (
                        <VictoryScatter
                          key={`missing-${series.id}`}
                          name={`missing-${series.id}`}
                          data={series.missingData}
                          size={() => DOT_SIZE}
                          symbol="circle"
                          style={{
                            data: {
                              // Queued/running jobs: solid ring with a faint fill,
                              // so they read as "coming" and not as a gap to backfill.
                              fill: ({ datum }) =>
                                datum.status === 'in_progress'
                                  ? seriesColor
                                  : 'transparent',
                              fillOpacity: ({ datum }) =>
                                datum.status === 'in_progress' ? 0.35 : 1,
                              stroke: seriesColor,
                              strokeWidth: 2,
                              strokeDasharray: ({ datum }) =>
                                datum.status === 'in_progress' ? 'none' : '2,2',
                              opacity: 0.7,
                            },
                          }}
                          events={[
                            {
                              target: 'data',
                              eventHandlers: {
                                onMouseOver: (_evt, props) => {
                                  this.setState({
                                    hoverMissingDatum: props.datum,
                                  });
                                  return null;
                                },
                                onMouseOut: () => {
                                  this.setState({ hoverMissingDatum: null });
                                  return null;
                                },
                                onMouseDown: (evt) =>
                                  evt.stopPropagation(),
                                onClick: (_evt, props) => {
                                  const clickedDatum = props.datum;
                                  // Toggle off if the user clicks the already-locked dot;
                                  // otherwise lock onto the new dot and sync the URL.
                                  const isToggleOff =
                                    this.state.lockedMissingDatum
                                      ?.signature_id === clickedDatum.signature_id &&
                                    this.state.lockedMissingDatum?.pushId ===
                                      clickedDatum.pushId;
                                  this.setState({
                                    lockedMissingDatum: isToggleOff ? null : clickedDatum,
                                    lockedId: null,
                                  });
                                  this.props.updateStateParams?.({
                                    selectedDataPoint: isToggleOff
                                      ? null
                                      : {
                                          signature_id: clickedDatum.signature_id,
                                          dataPointId: clickedDatum.pushId,
                                        },
                                  });
                                  // Victory event handlers must return a value; null means no chart state mutation.
                                  return null;
                                },
                              },
                            },
                          ]}
                        />
                      );
                    })}

                  {hoverMissingDatum &&
                    this.renderMissingHighlightRing(hoverMissingDatum, false)}
                  {hoverMissingDatum &&
                    this.renderMissingTooltipLayer(hoverMissingDatum, false)}
                  {lockedMissingDatum &&
                    this.renderMissingHighlightRing(lockedMissingDatum, true)}
                  {lockedMissingDatum &&
                    this.renderMissingTooltipLayer(lockedMissingDatum, true)}

                  <VictoryScatter
                    name="scatter-plot"
                    symbol={({ datum }) => (datum._z ? datum._z[0] : 'circle')}
                    style={{
                      data: {
                        fill: ({ datum }) => {
                          const symbolType = datum._z || '';
                          return ((datum.alertSummary ||
                            hasHighlightedRevision(datum)) &&
                            highlightPoints) ||
                            symbolType[1] === 'fill'
                            ? datum.z
                            : '#fff';
                        },
                        strokeOpacity: ({ datum }) =>
                          (datum.alertSummary ||
                            hasHighlightedRevision(datum)) &&
                          highlightPoints
                            ? 0.3
                            : 100,
                        stroke: ({ datum }) => datum.z,
                        strokeWidth: ({ datum }) =>
                          (datum.alertSummary ||
                            hasHighlightedRevision(datum)) &&
                          highlightPoints
                            ? 12
                            : 2,
                      },
                    }}
                    size={() => DOT_SIZE}
                    data={scatterPlotData}
                    events={[
                      {
                        target: 'data',
                        eventHandlers: {
                          onMouseMove: () => [
                            {
                              target: 'data',
                              mutation: (props) => {
                                const id = props?.datum?.dataPointId;
                                if (id != null) this.setState({ hoverId: id });
                                return null;
                              },
                            },
                          ],
                          onMouseOut: () => [
                            {
                              target: 'data',
                              mutation: () => {
                                this.setState({ hoverId: null });
                                return null;
                              },
                            },
                          ],
                          onClick: () => [
                            {
                              target: 'data',
                              mutation: (props) => {
                                const id = props?.datum?.dataPointId;
                                if (id == null) return null;
                                this.setState((prev) => ({
                                  lockedId: prev.lockedId === id ? null : id,
                                  lockedMissingDatum: null,
                                }));
                                const signatureId =
                                  props?.datum?.signature_id ?? null;
                                this.props.updateStateParams?.({
                                  selectedDataPoint:
                                    this.state.lockedId === id
                                      ? null
                                      : {
                                          ...(signatureId
                                            ? { signature_id: signatureId }
                                            : {}),
                                          dataPointId: id,
                                        },
                                });
                                return null;
                              },
                            },
                          ],
                          onMouseDown: (evt) => evt.stopPropagation(),
                        },
                      },
                    ]}
                  />
                  {hoverDatum && (
                    <VictoryScatter
                      name="hover-layer"
                      data={[hoverDatum]}
                      size={() => DOT_SIZE}
                      groupComponent={<g pointerEvents="none" />}
                      style={{
                        data: {
                          pointerEvents: 'none',
                          fill: hoverDatum.z,
                          stroke: hoverDatum.z,
                          strokeOpacity: 0.3,
                          strokeWidth: 12,
                        },
                      }}
                      labels={() => ' '}
                      labelComponent={
                        <VictoryTooltip
                          active
                          renderInPortal
                          activateData={false}
                          pointerLength={0}
                          flyoutStyle={{ pointerEvents: 'none' }}
                          style={{ pointerEvents: 'none' }}
                          flyoutComponent={
                            <GraphTooltip
                              infraAffectedData={infraAffectedData}
                              lockTooltip={false}
                              closeTooltip={() =>
                                this.setState({ hoverId: null })
                              }
                              windowWidth={width}
                              {...this.props}
                            />
                          }
                        />
                      }
                    />
                  )}
                  {lockedDatum && (
                    <VictoryScatter
                      name="lock-layer"
                      data={[lockedDatum]}
                      size={() => DOT_SIZE}
                      groupComponent={<g pointerEvents="none" />}
                      style={{
                        data: {
                          pointerEvents: 'none',
                          fill: lockedDatum.z,
                          stroke: lockedDatum.z,
                          strokeOpacity: 0.3,
                          strokeWidth: 12,
                        },
                      }}
                      labels={() => ' '}
                      labelComponent={
                        <VictoryTooltip
                          active
                          renderInPortal
                          activateData={false}
                          pointerLength={0}
                          flyoutStyle={{ pointerEvents: 'none' }}
                          style={{ pointerEvents: 'none' }}
                          flyoutComponent={
                            <GraphTooltip
                              infraAffectedData={infraAffectedData}
                              lockTooltip
                              closeTooltip={this.clearLock}
                              windowWidth={width}
                              {...this.props}
                            />
                          }
                        />
                      }
                    />
                  )}

                  <VictoryAxis
                    dependentAxis
                    tickCount={9}
                    style={axisStyle}
                    tickFormat={this.setLeftPadding}
                    tickLabelComponent={positionedTick}
                    axisLabelComponent={positionedLabel}
                    label={yAxisLabel}
                  />
                  <VictoryAxis
                    tickCount={6}
                    tickFormat={this.setRightPadding}
                    style={axisStyle}
                    fixLabelOverlap
                  />
                </VictoryChart>
              </Col>
            </Row>
          </React.Fragment>
        )}

        {showTable && (
          <Row>
            <TableView testData={testData} {...this.props} />
          </Row>
        )}
      </span>
    );
  }
}

GraphsContainer.propTypes = {
  testData: PropTypes.arrayOf(PropTypes.shape({})),
  changelogData: PropTypes.arrayOf(PropTypes.shape({})),
  measurementUnits: PropTypes.instanceOf(Set).isRequired,
  updateStateParams: PropTypes.func.isRequired,
  zoom: PropTypes.shape({}),
  selectedDataPoint: PropTypes.shape({}),
  highlightAlerts: PropTypes.bool,
  highlightInitialDataPoints: PropTypes.bool,
  showMissingJobs: PropTypes.bool,
  sharedBackfills: PropTypes.arrayOf(PropTypes.shape({})),
  backfillBoxes: PropTypes.arrayOf(
    PropTypes.shape({
      key: PropTypes.string.isRequired,
      x0: PropTypes.instanceOf(Date).isRequired,
      x1: PropTypes.instanceOf(Date).isRequired,
    }),
  ),
  highlightedRevisions: PropTypes.oneOfType([
    PropTypes.string,
    PropTypes.arrayOf(PropTypes.string),
  ]),
  timeRange: PropTypes.shape({}).isRequired,
};

export default GraphsContainer;
