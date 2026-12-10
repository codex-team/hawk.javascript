import type { Json, JsonNode } from '@hawk.so/types';
import { Sanitizer } from '@hawk.so/core';
import { onCLS, onINP, onLCP, onFCP, onTTFB } from 'web-vitals';
import { onFetch } from '../utils/fetch-observer';
import {
  isPerformanceIssueDetectorEnabled,
  PERFORMANCE_ISSUE_ADDON_KEYS,
  type PerformanceIssueEvent,
  type PerformanceIssuesOptions,
  type LoAFEntry,
  type LoAFScript,
  type LongTaskPerformanceEntry,
  type SlowFetchOptions,
  type WebVitalName,
  type WebVitalMetric,
  type WebVitalOptions,
  type WebVitalRatingThresholds
} from '../types/issues';

/** Default threshold for Long Tasks detector (ms). */
export const DEFAULT_LONG_TASK_THRESHOLD_MS = 100;

/** Default threshold for Long Animation Frames detector (ms). */
export const DEFAULT_LOAF_THRESHOLD_MS = 300;

/** Default threshold for the slow fetch detector (ms). */
const DEFAULT_SLOW_FETCH_THRESHOLD_MS = 3000;

/**
 * Hard lower bound for custom detector thresholds (in ms).
 * Prevents near-zero values that would generate noisy, low-value issue reports.
 */
export const MIN_REPORTABLE_ISSUE_THRESHOLD_MS = 50;

const DEFAULT_WEB_VITAL_THRESHOLDS: Record<WebVitalName, WebVitalRatingThresholds> = {
  CLS: { official: [0.1, 0.25],
    reportPoorAbove: 0.35 },
  INP: { official: [200, 500],
    reportPoorAbove: 700 },
  LCP: { official: [2500, 4000],
    reportPoorAbove: 5000 },
  FCP: { official: [1800, 3000],
    reportPoorAbove: 4000 },
  TTFB: { official: [800, 1800],
    reportPoorAbove: 2500 },
};

/**
 * Builds a compact payload and sanitizes it before sending.
 * Drops null/undefined/empty-string values.
 *
 * @param entries - key/value pairs that should be included in the addon payload
 */
function sanitizeIssuePayload(entries: [string, JsonNode | null | undefined][]): Json {
  const payload: Json = {};

  for (const [key, value] of entries) {
    if (value !== null && value !== undefined && value !== '') {
      payload[key] = value;
    }
  }

  return Sanitizer.sanitize(payload) as Json;
}

/**
 * Checks whether a Long Task entry is worth reporting.
 *
 * Reportable when:
 * - duration >= threshold
 * - has at least one attribution with containerSrc, containerId, or containerName
 *
 * @param task - PerformanceLongTaskTiming entry from the observer
 * @param thresholdMs - minimum duration to consider the task reportable
 * @see https://developer.mozilla.org/en-US/docs/Web/API/PerformanceLongTaskTiming
 */
function isReportableLongTask(task: LongTaskPerformanceEntry, thresholdMs: number): boolean {
  if (Math.round(task.duration) < thresholdMs) {
    return false;
  }

  const primary = (task.attribution ?? [])[0];

  return !!primary && !!(primary.containerSrc || primary.containerId || primary.containerName);
}

/**
 * Checks whether a Long Animation Frame entry is worth reporting.
 *
 * Reportable when:
 * - duration >= threshold
 * - at least one script has sourceURL, sourceFunctionName, or invoker
 *
 * @param loaf - PerformanceLongAnimationFrameTiming entry from the observer
 * @param thresholdMs - minimum duration to consider the frame reportable
 * @see https://developer.mozilla.org/en-US/docs/Web/API/PerformanceLongAnimationFrameTiming
 */
function isReportableLoAF(loaf: LoAFEntry, thresholdMs: number): boolean {
  if (Math.round(loaf.duration) < thresholdMs) {
    return false;
  }

  return (loaf.scripts ?? []).some(
    (s) => s.sourceURL || s.sourceFunctionName || s.invoker
  );
}

/**
 * Checks whether a Web Vital metric should be reported.
 * Only poor-rated metrics are reported, and each metric name is reported at most once.
 *
 * @param metric - metric object from the web-vitals library
 * @param reported - set of already reported metric names (dedup guard)
 * @param webVitalsOptions
 */
function isReportableWebVital(
  metric: WebVitalMetric,
  reported: Set<string>,
  webVitalsOptions?: WebVitalOptions
): boolean {
  return metric.value > getWebVitalRatingThresholds(metric.name, webVitalsOptions).reportPoorAbove
    && !reported.has(metric.name);
}

/**
 * Returns poor-rating thresholds for a given Web Vital metric.
 * Uses defaults, but allows overriding only the `reportPoorAbove` value.
 *
 * @param metricName - Core Web Vital metric key (CLS/INP/LCP/FCP/TTFB)
 * @param webVitalsOptions - optional threshold overrides from user settings
 */
function getWebVitalRatingThresholds(metricName: WebVitalName, webVitalsOptions?: WebVitalOptions): WebVitalRatingThresholds {
  const defaults = DEFAULT_WEB_VITAL_THRESHOLDS[metricName];
  const override = webVitalsOptions?.reportPoorAbove?.[metricName];

  if (typeof override !== 'number' || Number.isNaN(override)) {
    return defaults;
  }

  return {
    official: defaults.official,
    reportPoorAbove: override,
  };
}

/**
 * Serializes a single PerformanceScriptTiming entry into a compact JSON payload.
 *
 * @param script - LoAF script timing entry
 * @see https://developer.mozilla.org/en-US/docs/Web/API/PerformanceScriptTiming
 */
function serializeScriptTiming(script: LoAFScript): Json {
  return sanitizeIssuePayload([
    ['invokerName', script.invoker],
    ['invokerType', script.invokerType],
    ['sourceUrl', script.sourceURL],
    ['sourceFunctionName', script.sourceFunctionName],
    ['sourceCharPosition', script.sourceCharPosition != null && script.sourceCharPosition >= 0 ? script.sourceCharPosition : null],
    ['scriptStartTimeMs', Math.round(script.startTime)],
    ['scriptDurationMs', Math.round(script.duration)],
    ['executionStartTimeMs', script.executionStart != null ? Math.round(script.executionStart) : null],
    ['forcedStyleAndLayoutDurationMs', script.forcedStyleAndLayoutDuration != null ? Math.round(script.forcedStyleAndLayoutDuration) : null],
    ['pauseDurationMs', script.pauseDuration != null ? Math.round(script.pauseDuration) : null],
    ['windowAttribution', script.windowAttribution],
  ]);
}

/**
 * Builds a {@link PerformanceIssueEvent} from a Long Task entry.
 * Addon key: "Long Task".
 *
 * @param task - PerformanceLongTaskTiming entry (already validated)
 * @see https://developer.mozilla.org/en-US/docs/Web/API/PerformanceLongTaskTiming
 */
function serializeLongTaskEvent(task: LongTaskPerformanceEntry): PerformanceIssueEvent {
  const primary = task.attribution![0];
  const containerIdentifier = primary.containerSrc || primary.containerId || primary.containerName;

  return {
    title: 'Long Task — ' + containerIdentifier,
    addons: {
      [PERFORMANCE_ISSUE_ADDON_KEYS.longTask]: sanitizeIssuePayload([
        ['taskStartTimeMs', Math.round(task.startTime)],
        ['taskDurationMs', Math.round(task.duration)],
        ['attributionSourceType', primary.name],
        ['containerElementType', primary.containerType],
        ['containerSourceUrl', primary.containerSrc],
        ['containerElementId', primary.containerId],
        ['containerElementName', primary.containerName],
      ]),
    },
  };
}

/**
 * Builds a {@link PerformanceIssueEvent} from a Long Animation Frame entry.
 * Addon key: "Long Animation Frame".
 *
 * @param loaf - PerformanceLongAnimationFrameTiming entry (already validated)
 * @see https://developer.mozilla.org/en-US/docs/Web/API/PerformanceLongAnimationFrameTiming
 */
function serializeLoAFEvent(loaf: LoAFEntry): PerformanceIssueEvent {
  const scripts = (loaf.scripts ?? []).filter(
    (s) => s.sourceURL || s.sourceFunctionName || s.invoker
  );
  const topScript = scripts[0];
  const culprit = topScript?.sourceFunctionName
    || topScript?.invoker
    || topScript?.sourceURL
    || '';

  return {
    title: 'Long Animation Frame' + (culprit ? ` — ${culprit}` : ''),
    addons: {
      [PERFORMANCE_ISSUE_ADDON_KEYS.longFrame]: sanitizeIssuePayload([
        ['frameStartTimeMs', Math.round(loaf.startTime)],
        ['frameDurationMs', Math.round(loaf.duration)],
        ['frameBlockingDurationMs', loaf.blockingDuration != null ? Math.round(loaf.blockingDuration) : null],
        ['renderStartTimeMs', loaf.renderStart != null ? Math.round(loaf.renderStart) : null],
        ['styleAndLayoutStartTimeMs', loaf.styleAndLayoutStart != null ? Math.round(loaf.styleAndLayoutStart) : null],
        ['firstUIEventTimeMs', loaf.firstUIEventTimestamp != null ? Math.round(loaf.firstUIEventTimestamp) : null],
        ['scripts', scripts.reduce<Json>((acc, s, i) => {
          acc[`script_${i}`] = serializeScriptTiming(s);

          return acc;
        }, {})],
      ]),
    },
  };
}

/**
 * Builds a {@link PerformanceIssueEvent} from a poor Web Vital metric.
 * Addon key: "Web Vitals".
 *
 * @param metric - metric object from the web-vitals library
 */
function serializeWebVitalEvent(metric: WebVitalMetric): PerformanceIssueEvent {
  const metricLabels = new Map<string, string>([
    ['CLS', 'Cumulative Layout Shift'],
    ['INP', 'Interaction to Next Paint'],
    ['LCP', 'Largest Contentful Paint'],
    ['FCP', 'First Contentful Paint'],
    ['TTFB', 'Time to First Byte'],
  ]);
  const metricLabel = metricLabels.get(metric.name) ?? metric.name;

  return {
    title: `Poor Web Vital: ${metric.name} (${metricLabel})`,
    addons: {
      [PERFORMANCE_ISSUE_ADDON_KEYS.webVitals]: sanitizeIssuePayload([
        ['metricName', metric.name],
        ['metricValue', metric.value],
        ['metricRating', metric.rating],
        ['metricDelta', metric.delta],
        ['metricNavigationType', metric.navigationType],
      ]),
    },
  };
}

/**
 * Performance issues monitor.
 *
 * Observes browser Performance API entries, Web Vitals metrics and fetch calls,
 * validates them against configured thresholds and filtering rules,
 * and emits structured {@link PerformanceIssueEvent} payloads.
 *
 * Supported detectors:
 * - **Long Tasks** — cross-origin / iframe tasks with identifiable container
 * - **Long Animation Frames** — frames with at least one identifiable script
 * - **Web Vitals** — poor-rated Core Web Vitals (LCP, FCP, TTFB, INP, CLS)
 * - **Slow Fetch** — fetch calls that settle at or above the configured threshold
 */
export class PerformanceIssuesMonitor {
  /** Cleanup callbacks for active detectors. */
  private readonly stopDetectors: (() => void)[] = [];

  /**
   * Initializes enabled detectors based on the provided options.
   *
   * @param options - detector configuration
   * @param onIssue - callback invoked for each detected performance issue
   */
  public init(options: PerformanceIssuesOptions, onIssue: (event: PerformanceIssueEvent) => void): void {
    this.dispose();
    let active = true;

    this.stopDetectors.push(() => {
      active = false;
    });

    const reportIssue = (event: PerformanceIssueEvent): void => {
      if (active) {
        onIssue(event);
      }
    };

    const detectors = [
      {
        option: options.longTasks,
        type: 'longtask',
        defaultMs: DEFAULT_LONG_TASK_THRESHOLD_MS,
        process(entry: PerformanceEntry, ms: number): PerformanceIssueEvent | null {
          const task = entry as LongTaskPerformanceEntry;

          return isReportableLongTask(task, ms) ? serializeLongTaskEvent(task) : null;
        },
      },
      {
        option: options.longAnimationFrames,
        type: 'long-animation-frame',
        defaultMs: DEFAULT_LOAF_THRESHOLD_MS,
        process(entry: PerformanceEntry, ms: number): PerformanceIssueEvent | null {
          const loaf = entry as LoAFEntry;

          return isReportableLoAF(loaf, ms) ? serializeLoAFEvent(loaf) : null;
        },
      },
    ];

    detectors.forEach(({ option, type, defaultMs, process }) => {
      if (!isPerformanceIssueDetectorEnabled(option)) {
        return;
      }

      const custom = typeof option === 'object' ? option?.thresholdMs : undefined;
      const thresholdMs = Math.max(MIN_REPORTABLE_ISSUE_THRESHOLD_MS,
        typeof custom === 'number' && !Number.isNaN(custom) ? Math.round(custom) : defaultMs);

      const observer = this.observe(type, (entry) => {
        const event = process(entry, thresholdMs);

        if (event) {
          reportIssue(event);
        }
      });

      if (observer) {
        this.stopDetectors.push(() => observer.disconnect());
      }
    });

    if (isPerformanceIssueDetectorEnabled(options.webVitals)) {
      this.observeWebVitals(reportIssue, typeof options.webVitals === 'object' ? options.webVitals : undefined);
    }

    if (isPerformanceIssueDetectorEnabled(options.slowFetch)) {
      const optionsForFetch = typeof options.slowFetch === 'object' ? options.slowFetch : undefined;

      this.stopDetectors.push(this.observeSlowFetch(reportIssue, optionsForFetch));
    }
  }

  /** Stops reporting and removes active detector subscriptions. */
  public dispose(): void {
    for (const stop of this.stopDetectors.splice(0)) {
      stop();
    }
  }

  /**
   * Creates a PerformanceObserver for the given entry type.
   * Returns null if the browser does not support the entry type or the observer fails.
   *
   * @param type - performance entry type (e.g. "longtask", "long-animation-frame")
   * @param onEntry - callback invoked for each observed entry
   */
  private observe(type: string, onEntry: (entry: PerformanceEntry) => void): PerformanceObserver | null {
    if (!supportsEntryType(type)) {
      return null;
    }

    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          onEntry(entry);
        }
      });

      observer.observe({ type,
        buffered: true });

      return observer;
    } catch {
      return null;
    }
  }

  /**
   * Subscribes to Core Web Vitals via the web-vitals library.
   * Emits one issue per poor-rated metric; each metric name is reported at most once.
   *
   * @param onIssue - callback invoked for each poor metric
   * @param webVitalsOptions
   */
  private observeWebVitals(onIssue: (event: PerformanceIssueEvent) => void, webVitalsOptions?: WebVitalOptions): void {
    const reported = new Set<string>();

    const report = (metric: WebVitalMetric): void => {
      if (!isReportableWebVital(metric, reported, webVitalsOptions)) {
        return;
      }

      reported.add(metric.name);
      onIssue(serializeWebVitalEvent(metric));
    };

    onCLS(report);
    onINP(report);
    onLCP(report);
    onFCP(report);
    onTTFB(report);
  }

  /**
   * Reports slow HTTP fetch calls when their promises settle.
   *
   * @param onIssue - callback invoked for each slow fetch
   * @param options - threshold and optional URL filter
   */
  private observeSlowFetch(onIssue: (event: PerformanceIssueEvent) => void, options?: SlowFetchOptions): () => void {
    const custom = options?.thresholdMs;
    const thresholdMs = Math.max(MIN_REPORTABLE_ISSUE_THRESHOLD_MS,
      typeof custom === 'number' && Number.isFinite(custom) ? Math.round(custom) : DEFAULT_SLOW_FETCH_THRESHOLD_MS);

    return onFetch((details) => {
      if (details.duringTransportSend || details.durationMs < thresholdMs) {
        return;
      }

      const url = new URL(details.url, details.baseUrl);

      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || options?.ignoreUrl?.(url)) {
        return;
      }

      onIssue({
        title: 'Slow Fetch',
        addons: {
          [PERFORMANCE_ISSUE_ADDON_KEYS.slowFetch]: sanitizeIssuePayload([
            ['url', `${url.origin}${url.pathname}`],
            ['method', details.method],
            ['durationMs', Math.round(details.durationMs)],
            ['statusCode', details.response?.status],
          ]),
        },
      });
    });
  }
}

/**
 * Checks whether the browser supports a given performance entry type.
 *
 * @param type - entry type to check (e.g. "longtask", "long-animation-frame")
 */
function supportsEntryType(type: string): boolean {
  try {
    return (
      typeof PerformanceObserver !== 'undefined' &&
      typeof PerformanceObserver.supportedEntryTypes !== 'undefined' &&
      PerformanceObserver.supportedEntryTypes.includes(type)
    );
  } catch {
    return false;
  }
}
