'use client';

import { stageFormDataFiles } from '@/lib/storage/stage-form-data';
import { AttachmentDeleteButton } from '@/components/attachments/AttachmentDeleteButton';
import { MarketingContentImagePreview } from '@/components/reports/MarketingContentImagePreview';
import { MarketingReportsAccessState } from '@/components/reports/MarketingReportsAccessState';
import { useBackNavigation } from '@/hooks/useBackNavigation';
import { useCreateReport } from '@/hooks/useCreateReport';
import { useMarketingReportsAccess } from '@/hooks/useMarketingReportsAccess';
import { useReport } from '@/hooks/useReport';
import { useUpdateReport } from '@/hooks/useUpdateReport';
import {
  getMarketingCampaignTypeAvailability,
  getMarketingObjectiveAvailability,
  requiresMarketingCampaignType,
  requiresMarketingObjective,
  usesMarketingPresetMetrics,
} from '@/lib/marketing-report-config';
import {
  buildNarrativeReportNotes,
  createMarketingMetricPreset,
  getContentCreationEntries,
  getContentCreationObservations,
  getContentCreationResults,
  getMarketingCampaignTypeOptionsForReportType,
  getMarketingObjectiveOptionsForReportType,
  getMarketingObjectivesForReportType,
  getMarketingSubmissionKind,
  getWeeklyPlanItems,
  MARKETING_CAMPAIGN_TYPE_OPTIONS,
  MARKETING_OBJECTIVE_INFO,
  MARKETING_REPORT_TYPE_OPTIONS,
  parseNoteSections,
  REPORT_CURRENCY_CODE,
  REPORT_CURRENCY_SYMBOL,
  type MarketingMetricTemplate,
} from '@/lib/report-utils';
import {
  WEEKLY_PLAN_ITEM_MAX_LENGTH,
  type MarketingCampaignType,
  type MarketingObjective,
  type MarketingReportType,
  type MarketingSubmissionKind,
  type ReportCreateInput,
} from '@/lib/schemas/report.schema';
import {
  Badge,
  Button,
  Card,
  Checkbox,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
  EmptyState,
  FormGroup,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  useToast,
  PageTitle,
} from '@hr-portal/ui';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  FileText,
  ImagePlus,
  Loader2,
  Plus,
  RotateCcw,
  Send,
  X,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

type MetricEntry = MarketingMetricTemplate & {
  id: string;
  imagePath?: string | null;
  imagePreviewUrl?: string | null;
};

const REPORT_TYPE = 'marketing' as const;
const REPORT_CURRENCY_UNIT = REPORT_CURRENCY_CODE.toLowerCase();
const INTEGER_ONLY_UNITS = new Set(['count']);
const TENTH_STEP_UNITS = new Set(['seconds']);
const HUNDREDTH_STEP_UNITS = new Set(['%', 'php', 'usd', 'aud', 'x']);
const MARKETING_METRIC_UNIT_OPTIONS = [
  { value: 'count', label: 'Count' },
  { value: '%', label: '%' },
  { value: REPORT_CURRENCY_UNIT, label: `${REPORT_CURRENCY_SYMBOL}` },
  { value: 'x', label: 'Multiplier (x)' },
  { value: 'seconds', label: 'Seconds (sec)' },
  { value: 'position', label: 'Position (rank)' },
] as const;
const MARKETING_CAMPAIGN_TYPE_SET = new Set(
  MARKETING_CAMPAIGN_TYPE_OPTIONS.map((option) => option.value)
);
const MARKETING_REPORT_TYPE_SET = new Set(
  MARKETING_REPORT_TYPE_OPTIONS.map((option) => option.value)
);
const MARKETING_OBJECTIVE_SET = new Set(
  Object.keys(MARKETING_OBJECTIVE_INFO) as Array<MarketingObjective>
);
const MARKETING_METRIC_UNIT_SET = new Set(
  MARKETING_METRIC_UNIT_OPTIONS.map((option) => option.value)
);
const CONTENT_CREATION_APP_OPTIONS = ['Facebook', 'Instagram'] as const;
let metricEntryIdCounter = 0;

interface MetricValueRule {
  min?: number;
  step: string;
  allowDecimal: boolean;
}

interface MarketingReportEditorProps {
  mode: 'create' | 'edit';
  reportId?: string;
}

interface NumericInputAdornment {
  prefix?: string;
  suffix?: string;
}

const NUMERIC_INPUT_PREFIX_PADDING_CLASS = 'pl-14';

function normalizeMetricUnit(unit: string): string {
  return unit.trim().toLowerCase();
}

function resolveMetricUnit(unit: string | null | undefined): string {
  const normalizedUnit = normalizeMetricUnit(unit ?? '');
  return normalizedUnit || 'count';
}

function getMetricUnitLabel(unit: string): string {
  const matchedOption = MARKETING_METRIC_UNIT_OPTIONS.find((option) => option.value === unit);

  if (matchedOption) {
    return matchedOption.label;
  }

  return unit;
}

function getMetricUnitOptions(unit: string): Array<{ value: string; label: string }> {
  const normalizedUnit = resolveMetricUnit(unit);

  if (MARKETING_METRIC_UNIT_SET.has(normalizedUnit)) {
    return [...MARKETING_METRIC_UNIT_OPTIONS];
  }

  return [
    ...MARKETING_METRIC_UNIT_OPTIONS,
    { value: normalizedUnit, label: `Current unit (${getMetricUnitLabel(normalizedUnit)})` },
  ];
}

function normalizeMetricName(name: string): string {
  return name.trim().toLowerCase();
}

function getMetricValueRule(metricName: string, unit: string): MetricValueRule {
  const normalizedUnit = normalizeMetricUnit(unit);
  const normalizedName = normalizeMetricName(metricName);

  if (normalizedName === 'frequency') {
    return {
      min: 1,
      step: '0.01',
      allowDecimal: true,
    };
  }

  if (INTEGER_ONLY_UNITS.has(normalizedUnit)) {
    return {
      min: 0,
      step: '1',
      allowDecimal: false,
    };
  }

  if (TENTH_STEP_UNITS.has(normalizedUnit)) {
    return {
      min: 0,
      step: '0.1',
      allowDecimal: true,
    };
  }

  if (HUNDREDTH_STEP_UNITS.has(normalizedUnit)) {
    return {
      min: 0,
      step: '0.01',
      allowDecimal: true,
    };
  }

  return {
    min: 0,
    step: '0.01',
    allowDecimal: true,
  };
}

function sanitizeMetricValue(value: string, metricName: string, unit: string): string {
  if (!value.trim()) {
    return '';
  }

  const parsedValue = Number(value);
  if (!Number.isFinite(parsedValue)) {
    return '0';
  }

  const rule = getMetricValueRule(metricName, unit);

  if (!rule.allowDecimal) {
    const roundedValue = Math.round(parsedValue);
    const clampedValue = rule.min !== undefined ? Math.max(rule.min, roundedValue) : roundedValue;
    return String(clampedValue);
  }

  const clampedValue = rule.min !== undefined ? Math.max(rule.min, parsedValue) : parsedValue;
  return String(clampedValue);
}

function parseMetricValue(value: string, metricName: string, unit: string): number {
  const parsedValue = Number(value);
  if (!Number.isFinite(parsedValue)) {
    return 0;
  }

  const rule = getMetricValueRule(metricName, unit);

  if (!rule.allowDecimal) {
    const roundedValue = Math.round(parsedValue);
    return rule.min !== undefined ? Math.max(rule.min, roundedValue) : roundedValue;
  }

  return rule.min !== undefined ? Math.max(rule.min, parsedValue) : parsedValue;
}

function createMetricEntryId(): string {
  metricEntryIdCounter += 1;
  return `metric-${metricEntryIdCounter}`;
}

function toMetricEntry(metric: MarketingMetricTemplate): MetricEntry {
  return {
    ...metric,
    unit: resolveMetricUnit(metric.unit),
    id: createMetricEntryId(),
  };
}

function toMetricEntries(metrics: MarketingMetricTemplate[]): MetricEntry[] {
  return metrics.map((metric) => toMetricEntry(metric));
}

function mapCustomMetricsFromDraft(
  metrics: Array<{ metric_name: string; metric_value: number; metric_unit: string | null }> | undefined
): Array<MetricEntry> {
  return (metrics ?? []).map((metric) => ({
    id: createMetricEntryId(),
    name: metric.metric_name,
    value: String(metric.metric_value ?? 0),
    unit: resolveMetricUnit(metric.metric_unit),
    locked: false,
    analyticsCategory: 'supporting',
  }));
}

function mapMetricsFromDraft(
  reportType: MarketingReportType,
  campaignType: MarketingCampaignType | null | undefined,
  objective: MarketingObjective | ReadonlyArray<MarketingObjective> | null | undefined,
  metrics: Array<{ metric_name: string; metric_value: number; metric_unit: string | null }> | undefined
): Array<MetricEntry> {
  const presetMetrics = createMarketingMetricPreset(reportType, campaignType, objective);
  const existingMetrics = new Map(
    (metrics ?? []).map((metric) => [normalizeMetricName(metric.metric_name), metric])
  );

  const resolvedMetrics = presetMetrics.map((presetMetric) => {
    const existingMetric = existingMetrics.get(normalizeMetricName(presetMetric.name));

    if (existingMetric) {
      existingMetrics.delete(normalizeMetricName(presetMetric.name));
      return toMetricEntry({
        ...presetMetric,
        value: String(existingMetric.metric_value ?? 0),
        unit: resolveMetricUnit(existingMetric.metric_unit || presetMetric.unit),
      });
    }

    return toMetricEntry(presetMetric);
  });

  existingMetrics.forEach((metric) => {
    resolvedMetrics.push({
      id: createMetricEntryId(),
      name: metric.metric_name,
      value: String(metric.metric_value ?? 0),
      unit: resolveMetricUnit(metric.metric_unit),
      locked: false,
      analyticsCategory: 'supporting',
    });
  });

  return resolvedMetrics.length > 0
    ? resolvedMetrics
    : toMetricEntries(createMarketingMetricPreset(reportType, campaignType, objective));
}

function normalizeMarketingReportType(
  reportType: string | null | undefined,
  primaryChannel?: string | null
): MarketingReportType | '' {
  if (reportType && MARKETING_REPORT_TYPE_SET.has(reportType as MarketingReportType)) {
    return reportType as MarketingReportType;
  }

  if (primaryChannel === 'Meta Ads') {
    return 'Facebook Ads';
  }

  if (primaryChannel === 'Google Ads') {
    return 'Google Ads';
  }

  return '';
}

function normalizeMarketingCampaignType(
  campaignType: string | null | undefined
): MarketingCampaignType | '' {
  if (!campaignType || !MARKETING_CAMPAIGN_TYPE_SET.has(campaignType as MarketingCampaignType)) {
    return '';
  }

  return campaignType as MarketingCampaignType;
}

function normalizeMarketingObjectives(
  objectives: ReadonlyArray<string | null | undefined>
): Array<MarketingObjective> {
  return Array.from(
    new Set(
      objectives.filter(
        (objective): objective is MarketingObjective =>
          Boolean(objective) && MARKETING_OBJECTIVE_SET.has(objective as MarketingObjective)
      )
    )
  );
}

function toDefinedMarketingReportType(
  reportType: MarketingReportType | ''
): MarketingReportType | undefined {
  return reportType ? reportType : undefined;
}

function toDefinedMarketingCampaignType(
  campaignType: MarketingCampaignType | ''
): MarketingCampaignType | undefined {
  return campaignType ? campaignType : undefined;
}

function getNumericInputAdornment(unit: string): NumericInputAdornment {
  const normalizedUnit = normalizeMetricUnit(unit);

  if (normalizedUnit === 'php') {
    return { prefix: 'Php' };
  }

  if (normalizedUnit === 'usd' || normalizedUnit === 'aud') {
    return { prefix: REPORT_CURRENCY_SYMBOL };
  }

  if (normalizedUnit === '%') {
    return { suffix: '%' };
  }

  if (normalizedUnit === 'seconds') {
    return { suffix: 'sec' };
  }

  if (normalizedUnit === 'x') {
    return { suffix: 'x' };
  }

  return {};
}

export function MarketingReportEditor({ mode, reportId }: MarketingReportEditorProps) {
  const isEditMode = mode === 'edit';
  const router = useRouter();
  const handleBack = useBackNavigation({ fallbackPath: isEditMode && reportId ? `/reports/${reportId}` : '/reports' });
  const createReport = useCreateReport();
  const updateReport = useUpdateReport();
  const { addToast } = useToast();
  const marketingAccess = useMarketingReportsAccess();
  const { data: reportData, isLoading: isReportLoading, error: reportError } = useReport(
    isEditMode ? reportId : null
  );

  const report = reportData?.data;
  const hydratedDraftIdRef = useRef<string | null>(null);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isSavingRef = useRef(false);
  const contentImageInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  // Content images are deleted from storage only once no saved version of the report uses
  // them: paths in the last saved report, plus images uploaded in this session.
  const savedImagePathsRef = useRef<Set<string>>(new Set());
  const sessionImagePathsRef = useRef<Set<string>>(new Set());

  const [activeReportId, setActiveReportId] = useState<string | null>(reportId ?? null);
  const [isFormReady, setIsFormReady] = useState(!isEditMode);
  const [submissionKind, setSubmissionKind] = useState<MarketingSubmissionKind>('weekly_summary');
  const [marketingReportType, setMarketingReportType] = useState<MarketingReportType | ''>('');
  const [campaignType, setCampaignType] = useState<MarketingCampaignType | ''>('');
  const [objective, setObjective] = useState<MarketingObjective | ''>('');
  const [selectedObjectives, setSelectedObjectives] = useState<Array<MarketingObjective>>([]);
  const [totalSpend, setTotalSpend] = useState('0');
  const [periodStart, setPeriodStart] = useState('');
  const [periodEnd, setPeriodEnd] = useState('');
  const [weeklyPlanItems, setWeeklyPlanItems] = useState<Array<string>>(['']);
  const [notes, setNotes] = useState('');
  const [results, setResults] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [metrics, setMetrics] = useState<Array<MetricEntry>>([]);
  const [uploadingMetricIds, setUploadingMetricIds] = useState<Array<string>>([]);

  const selectedMarketingReportType = useMemo(
    () => MARKETING_REPORT_TYPE_OPTIONS.find((option) => option.value === marketingReportType),
    [marketingReportType]
  );
  const resolvedMarketingReportType = toDefinedMarketingReportType(marketingReportType);
  const resolvedCampaignType = toDefinedMarketingCampaignType(campaignType);
  const availableCampaignTypes = useMemo(
    () => getMarketingCampaignTypeOptionsForReportType(resolvedMarketingReportType),
    [resolvedMarketingReportType]
  );
  const selectedCampaignType = useMemo(
    () => availableCampaignTypes.find((option) => option.value === campaignType),
    [availableCampaignTypes, campaignType]
  );
  const campaignTypeAvailability = getMarketingCampaignTypeAvailability(marketingReportType);
  const objectiveAvailability = getMarketingObjectiveAvailability(marketingReportType);
  const isWeeklyPlanMode = submissionKind === 'weekly_plan';
  const showCampaignType = campaignTypeAvailability !== 'hidden';
  const showObjective = objectiveAvailability !== 'hidden';
  const campaignTypeSelectDisabled = campaignTypeAvailability !== 'enabled';
  const objectiveSelectDisabled = objectiveAvailability !== 'enabled';
  const presetMetricsEnabled = usesMarketingPresetMetrics(marketingReportType);
  const availableObjectives = useMemo(
    () => getMarketingObjectiveOptionsForReportType(resolvedMarketingReportType, resolvedCampaignType),
    [resolvedCampaignType, resolvedMarketingReportType]
  );
  const isGoogleAdsReport = marketingReportType === 'Google Ads';
  const selectedObjectiveInfo = !isGoogleAdsReport && objective ? MARKETING_OBJECTIVE_INFO[objective] : undefined;
  const isMutating = createReport.isPending || updateReport.isPending;
  const totalSpendAdornment = getNumericInputAdornment(REPORT_CURRENCY_CODE);
  const isContentCreationReport = marketingReportType === 'Organic Creation';
  const normalizedWeeklyPlanItems = useMemo(
    () => weeklyPlanItems.map((item) => item.trim()).filter(Boolean),
    [weeklyPlanItems]
  );
  const weeklyPlanItemErrors = useMemo(
    () =>
      weeklyPlanItems.map((item) =>
        item.length > WEEKLY_PLAN_ITEM_MAX_LENGTH
          ? `Plan item must be ${WEEKLY_PLAN_ITEM_MAX_LENGTH.toLocaleString()} characters or fewer.`
          : null
      ),
    [weeklyPlanItems]
  );

  useEffect(() => {
    if (isEditMode) {
      return;
    }

    if (campaignTypeAvailability !== 'enabled') {
      if (campaignType) {
        setCampaignType('');
      }

      if (objective) {
        setObjective('');
      }

      if (selectedObjectives.length > 0) {
        setSelectedObjectives([]);
      }

      return;
    }

    if (objective && !availableObjectives.includes(objective)) {
      setObjective('');
    }

    if (selectedObjectives.some((selectedObjective) => !availableObjectives.includes(selectedObjective))) {
      const nextSelectedObjectives = selectedObjectives.filter((selectedObjective) =>
        availableObjectives.includes(selectedObjective)
      );

      setSelectedObjectives(nextSelectedObjectives);

      if (isGoogleAdsReport) {
        setObjective(nextSelectedObjectives[0] ?? '');
      }
    }
  }, [availableObjectives, campaignType, campaignTypeAvailability, isEditMode, isGoogleAdsReport, objective, selectedObjectives]);

  useEffect(() => {
    if (isEditMode) {
      return;
    }

    if (!presetMetricsEnabled) {
      setMetrics((previous) => (previous.some((metric) => metric.locked) ? [] : previous));
      return;
    }

    setMetrics(
      resolvedMarketingReportType
        ? toMetricEntries(
            createMarketingMetricPreset(
              resolvedMarketingReportType,
              resolvedCampaignType,
              isGoogleAdsReport ? selectedObjectives : objective || undefined
            )
          )
        : []
    );
  }, [isEditMode, isGoogleAdsReport, objective, presetMetricsEnabled, resolvedCampaignType, resolvedMarketingReportType, selectedObjectives]);

  useEffect(() => {
    if (!isEditMode || !report || hydratedDraftIdRef.current === report.id) {
      return;
    }

    if (report.status !== 'draft') {
      setIsFormReady(true);
      hydratedDraftIdRef.current = report.id;
      return;
    }

    const marketingContext = report.marketing_context;
    const noteSections = parseNoteSections(report.notes || '');
    const contentCreationEntries = getContentCreationEntries(marketingContext, report.report_metrics).map((entry) => ({
      id: createMetricEntryId(),
      name: entry.platform,
      value: String(entry.posts),
      unit: 'count',
      locked: false,
      analyticsCategory: 'outcome' as const,
      imagePath: entry.imagePath ?? null,
    }));
    const nextReportType = normalizeMarketingReportType(
      marketingContext?.marketingReportType,
      marketingContext?.primaryChannel
    );
    const nextSubmissionKind = getMarketingSubmissionKind(marketingContext);
    const nextWeeklyPlanItems = getWeeklyPlanItems(marketingContext, report.notes);
    const resolvedNextReportType = toDefinedMarketingReportType(nextReportType);
    const nextAvailableCampaignTypes = getMarketingCampaignTypeOptionsForReportType(resolvedNextReportType);
    const nextCampaignTypeAvailability = getMarketingCampaignTypeAvailability(nextReportType);
    const nextCampaignType = nextCampaignTypeAvailability === 'enabled'
      ? (marketingContext?.campaignType ?? nextAvailableCampaignTypes[0]?.value ?? '')
      : '';
    const nextAvailableObjectives = nextCampaignType
      ? getMarketingObjectiveOptionsForReportType(resolvedNextReportType, nextCampaignType)
      : [];
    const nextSelectedObjectives = nextReportType === 'Google Ads'
      ? normalizeMarketingObjectives([
          ...(marketingContext?.objectives ?? []),
          marketingContext?.objective ?? null,
        ]).filter((value) => nextAvailableObjectives.includes(value))
      : [];
    const nextObjective = usesMarketingPresetMetrics(nextReportType)
      ? nextReportType === 'Google Ads'
        ? (nextSelectedObjectives[0] ?? '')
        : (marketingContext?.objective ?? nextAvailableObjectives[0] ?? '')
      : '';

  setSubmissionKind(nextSubmissionKind);
    setMarketingReportType(nextReportType);
    setCampaignType(nextCampaignType);
    setObjective(nextObjective);
    setSelectedObjectives(nextSelectedObjectives);
    setTotalSpend(String(marketingContext?.totalSpend ?? 0));
    setPeriodStart(report.period_start ?? '');
    setPeriodEnd(report.period_end ?? '');
  setWeeklyPlanItems(nextWeeklyPlanItems.length > 0 ? nextWeeklyPlanItems : ['']);
    setNotes(getContentCreationObservations(marketingContext, noteSections));
    setResults(getContentCreationResults(marketingContext, noteSections));
    setMetrics(
      nextReportType === 'Organic Creation'
        ? contentCreationEntries
        : usesMarketingPresetMetrics(nextReportType) && resolvedNextReportType
        ? mapMetricsFromDraft(
            resolvedNextReportType,
            nextCampaignType || undefined,
            nextReportType === 'Google Ads' ? nextSelectedObjectives : nextObjective || undefined,
            report.report_metrics
          )
        : mapCustomMetricsFromDraft(report.report_metrics)
    );
    savedImagePathsRef.current = new Set(
      contentCreationEntries
        .map((entry) => entry.imagePath)
        .filter((path): path is string => Boolean(path))
    );
    setActiveReportId(report.id);
    setLastSavedAt(report.updated_at ? new Date(report.updated_at) : null);
    setErrorMessage(null);
    setIsFormReady(true);
    hydratedDraftIdRef.current = report.id;
  }, [isEditMode, report]);

  const validateBaseFields = useCallback((): string | null => {
    if (isWeeklyPlanMode) {
      if (!periodStart || !periodEnd) {
        return 'Reporting period is required.';
      }

      if (normalizedWeeklyPlanItems.length === 0) {
        return 'Add at least one weekly plan item.';
      }

      const overLimitIndex = weeklyPlanItemErrors.findIndex(Boolean);
      if (overLimitIndex >= 0) {
        return `Plan item ${overLimitIndex + 1} must be ${WEEKLY_PLAN_ITEM_MAX_LENGTH.toLocaleString()} characters or fewer.`;
      }

      return null;
    }

    if (!marketingReportType.trim()) {
      return 'Report type is required.';
    }

    if (requiresMarketingCampaignType(marketingReportType) && !campaignType.trim()) {
      return 'Campaign type is required.';
    }

    if (requiresMarketingObjective(marketingReportType)) {
      if (isGoogleAdsReport && selectedObjectives.length === 0) {
        return 'At least one objective is required.';
      }

      if (!isGoogleAdsReport && !objective.trim()) {
        return 'Objective is required.';
      }
    }

    if (!periodStart || !periodEnd) {
      return 'Select the reporting period start and end dates.';
    }

    if (isWeeklyPlanMode) {
      if (normalizedWeeklyPlanItems.length === 0) {
        return 'Add at least one weekly plan item.';
      }

      return null;
    }

    if (!isContentCreationReport) {
      const parsedSpend = Number(totalSpend);
      if (!Number.isFinite(parsedSpend) || parsedSpend < 0) {
        return 'Total spend must be a valid non-negative amount.';
      }
    }

    if (!notes.trim()) {
      return isContentCreationReport
        ? 'Observations are required for organic creation reports.'
        : 'Campaign summary is required.';
    }

    if (isContentCreationReport && !results.trim()) {
      return 'Results are required for organic creation reports.';
    }

    if (uploadingMetricIds.length > 0) {
      return 'Wait for image uploads to finish before saving.';
    }

    return null;
  }, [campaignType, isContentCreationReport, isGoogleAdsReport, isWeeklyPlanMode, marketingReportType, normalizedWeeklyPlanItems.length, notes, objective, periodEnd, periodStart, results, selectedObjectives, totalSpend, uploadingMetricIds.length, weeklyPlanItemErrors]);

  const buildReportPayload = useCallback(
    (asDraft: boolean): ReportCreateInput => {
      if (isWeeklyPlanMode) {
        if (normalizedWeeklyPlanItems.length === 0) {
          throw new Error('Add at least one weekly plan item.');
        }

        return {
          reportType: REPORT_TYPE,
          periodStart,
          periodEnd,
          status: asDraft ? ('draft' as const) : ('submitted' as const),
          notes: buildNarrativeReportNotes({
            nextWeekPlans: normalizedWeeklyPlanItems,
          }),
          marketingContext: {
            submissionKind: 'weekly_plan',
            weeklyPlan: {
              items: normalizedWeeklyPlanItems,
            },
          },
          metrics: [],
        };
      }

      const normalizedCampaignType = normalizeMarketingCampaignType(campaignType);
      const normalizedObjectives = normalizeMarketingObjectives(
        isGoogleAdsReport ? selectedObjectives : [objective]
      );
      const normalizedObjective = normalizedObjectives[0];

      if (requiresMarketingCampaignType(marketingReportType) && !normalizedCampaignType) {
        throw new Error('Campaign type is required.');
      }

      if (requiresMarketingObjective(marketingReportType) && normalizedObjectives.length === 0) {
        throw new Error(isGoogleAdsReport ? 'At least one objective is required.' : 'Objective is required.');
      }

      const validMetrics = metrics
        .filter((metric) => metric.name.trim().length > 0)
        .map((metric) => ({
          metricName: metric.name,
          metricValue: parseMetricValue(metric.value, metric.name, metric.unit),
          metricUnit: metric.unit || 'count',
        }));

      const contentCreationEntries = isContentCreationReport
        ? metrics
            .filter((metric) => metric.name.trim().length > 0)
            .map((metric) => ({
              platform: metric.name,
              posts: Math.max(0, Math.round(parseMetricValue(metric.value, metric.name, metric.unit))),
              imagePath: metric.imagePath || undefined,
            }))
        : undefined;

      const contentCreation = isContentCreationReport
        ? {
            entries: contentCreationEntries ?? [],
            results,
            observations: notes,
          }
        : undefined;

      const marketingContext: ReportCreateInput['marketingContext'] = {
        submissionKind: 'weekly_summary',
        marketingReportType: normalizeMarketingReportType(marketingReportType) || undefined,
        campaignType: normalizedCampaignType || undefined,
        objective: normalizedObjective || undefined,
        objectives: isGoogleAdsReport ? normalizedObjectives : undefined,
        contentCreation,
      };

      if (!isContentCreationReport) {
        marketingContext.totalSpend = Number(totalSpend);
      }

      return {
        reportType: REPORT_TYPE,
        periodStart,
        periodEnd,
        status: asDraft ? ('draft' as const) : ('submitted' as const),
        notes: buildNarrativeReportNotes({
          summary: notes,
          results,
        }),
        marketingContext,
        metrics: isContentCreationReport ? [] : validMetrics,
      };
    },
    [
      campaignType,
      isGoogleAdsReport,
      isWeeklyPlanMode,
      marketingReportType,
      metrics,
      notes,
      normalizedWeeklyPlanItems,
      objective,
      periodEnd,
      periodStart,
      results,
      selectedObjectives,
      totalSpend,
    ]
  );

  const metricsRef = useRef(metrics);
  useEffect(() => {
    metricsRef.current = metrics;
  }, [metrics]);

  // The image paths buildReportPayload writes into the report (content creation only).
  const getPayloadImagePaths = useCallback(
    (): Array<string> =>
      isContentCreationReport
        ? metrics
            .filter((metric) => metric.name.trim().length > 0)
            .map((metric) => metric.imagePath)
            .filter((path): path is string => Boolean(path))
        : [],
    [isContentCreationReport, metrics]
  );

  const deleteContentImage = useCallback(async (path: string): Promise<boolean> => {
    try {
      const response = await fetch('/api/reports/content-images', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      return response.ok;
    } catch {
      return false;
    }
  }, []);

  // After a successful save, delete images that the saved report no longer uses and that
  // are not still on the form (an image added after the payload was built is kept).
  const cleanUpContentImages = useCallback(
    (savedPaths: Array<string>) => {
      const saved = new Set(savedPaths);
      const onForm = new Set(
        metricsRef.current
          .map((metric) => metric.imagePath)
          .filter((path): path is string => Boolean(path))
      );
      const candidates = [...savedImagePathsRef.current, ...sessionImagePathsRef.current];
      savedImagePathsRef.current = saved;
      for (const path of candidates) {
        if (saved.has(path) || onForm.has(path)) continue;
        sessionImagePathsRef.current.delete(path);
        // Best effort: a failed delete only leaves an unreferenced file behind.
        void deleteContentImage(path);
      }
    },
    [deleteContentImage]
  );

  const autoSaveDraft = useCallback(async (): Promise<void> => {
    if (!isFormReady || isSavingRef.current || validateBaseFields() !== null) {
      return;
    }

    isSavingRef.current = true;

    try {
      const payload = buildReportPayload(true);
      const savedImagePaths = getPayloadImagePaths();

      if (activeReportId) {
        await updateReport.mutateAsync({ id: activeReportId, payload });
        setLastSavedAt(new Date());
        cleanUpContentImages(savedImagePaths);
        return;
      }

      const response = await createReport.mutateAsync(payload);
      setActiveReportId(response.data.id);
      setLastSavedAt(new Date());
      cleanUpContentImages(savedImagePaths);
    } catch {
      // Silent failure keeps auto-save unobtrusive.
    } finally {
      isSavingRef.current = false;
    }
  }, [
    activeReportId,
    buildReportPayload,
    cleanUpContentImages,
    createReport,
    getPayloadImagePaths,
    isFormReady,
    updateReport,
    validateBaseFields,
  ]);

  useEffect(() => {
    if (!isFormReady || validateBaseFields() !== null) {
      return;
    }

    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
    }

    autoSaveTimerRef.current = setTimeout(() => {
      void autoSaveDraft();
    }, 10000);

    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
      }
    };
  }, [
    autoSaveDraft,
    campaignType,
    isFormReady,
    marketingReportType,
    metrics,
    notes,
    objective,
    periodEnd,
    periodStart,
    results,
    submissionKind,
    totalSpend,
    weeklyPlanItems,
    validateBaseFields,
  ]);

  const handleMetricChange = (index: number, field: 'name' | 'value' | 'unit', value: string) => {
    setMetrics((previous) =>
      previous.map((metric, metricIndex) =>
        metricIndex === index
          ? (() => {
              const nextUnit = field === 'unit' ? value : metric.unit;
              const nextValue =
                field === 'value'
                  ? value
                  : field === 'unit'
                    ? sanitizeMetricValue(metric.value, metric.name, nextUnit)
                    : metric.value;

              return {
                ...metric,
                name: field === 'name' ? value : metric.name,
                value: nextValue,
                unit: nextUnit,
              };
            })()
          : metric
      )
    );
  };

  const handleMetricBlur = (index: number) => {
    setMetrics((previous) =>
      previous.map((metric, metricIndex) =>
        metricIndex === index
          ? {
              ...metric,
              value: sanitizeMetricValue(metric.value, metric.name, metric.unit),
            }
          : metric
      )
    );
  };

  const handleContentImageUpload = async (metricId: string, file: File) => {
    const formData = new FormData();
    formData.set('file', file);
    setUploadingMetricIds((previous) => [...previous, metricId]);

    try {
      const response = await fetch('/api/reports/content-images', {
        method: 'POST',
        body: await stageFormDataFiles(formData),
      });
      const payload = await response.json() as { data?: { path: string; signedUrl: string }; error?: string };

      if (!response.ok || !payload.data) {
        throw new Error(payload.error || 'Failed to upload image.');
      }

      const uploadedImage = payload.data;
      sessionImagePathsRef.current.add(uploadedImage.path);

      setMetrics((previous) =>
        previous.map((metric) =>
          metric.id === metricId
            ? { ...metric, imagePath: uploadedImage.path, imagePreviewUrl: uploadedImage.signedUrl }
            : metric
        )
      );
    } catch (error) {
      addToast({
        title: 'Image upload failed',
        description: error instanceof Error ? error.message : 'Failed to upload image.',
        variant: 'error',
      });
    } finally {
      setUploadingMetricIds((previous) => previous.filter((id) => id !== metricId));
    }
  };

  const handleRemoveContentImage = async (metricId: string, imagePath: string) => {
    setMetrics((previous) =>
      previous.map((metric) =>
        metric.id === metricId ? { ...metric, imagePath: null, imagePreviewUrl: null } : metric
      )
    );

    // An image the saved draft still uses is deleted after the next successful save, so
    // leaving without saving keeps the draft and its image intact.
    if (!imagePath || savedImagePathsRef.current.has(imagePath)) return;

    sessionImagePathsRef.current.delete(imagePath);
    if (!(await deleteContentImage(imagePath))) {
      addToast({
        title: 'Image removal failed',
        description: 'The image was removed from this form but could not be deleted from storage.',
        variant: 'error',
      });
    }
  };

  const handleCampaignTypeChange = (value: MarketingCampaignType) => {
    if (campaignTypeAvailability !== 'enabled') {
      return;
    }

    setCampaignType(value);

    if (resolvedMarketingReportType === 'Google Ads') {
      const nextObjectives = getMarketingObjectivesForReportType(resolvedMarketingReportType, value);
      const nextSelectedObjectives = selectedObjectives.filter((selectedObjective) =>
        nextObjectives.includes(selectedObjective)
      );

      setSelectedObjectives(nextSelectedObjectives);
      setObjective(nextSelectedObjectives[0] ?? '');
      setMetrics(toMetricEntries(createMarketingMetricPreset(resolvedMarketingReportType, value, nextSelectedObjectives)));
      return;
    }

    if (isEditMode) {
      const nextObjectives = getMarketingObjectivesForReportType(resolvedMarketingReportType, value);
      const nextObjective = nextObjectives[0] ?? '';
      setObjective(nextObjective);
      setMetrics(
        resolvedMarketingReportType && nextObjective
          ? toMetricEntries(createMarketingMetricPreset(resolvedMarketingReportType, value, nextObjective))
          : []
      );
      return;
    }

    setObjective('');
    setMetrics([]);
  };

  const handleReportTypeChange = (value: MarketingReportType) => {
    setMarketingReportType(value);

    const nextCampaignTypeAvailability = getMarketingCampaignTypeAvailability(value);
    const nextObjectiveAvailability = getMarketingObjectiveAvailability(value);
    const nextPresetMetricsEnabled = usesMarketingPresetMetrics(value);
    const nextAvailableCampaignTypes = getMarketingCampaignTypeOptionsForReportType(value);
    const nextCampaignType = nextAvailableCampaignTypes.some((option) => option.value === campaignType)
      ? campaignType
      : '';
    const nextIsGoogleAdsReport = value === 'Google Ads';

    if (
      campaignType
      && !nextAvailableCampaignTypes.some((option) => option.value === campaignType)
    ) {
      setCampaignType('');
      setObjective('');
      setSelectedObjectives([]);
    }

    if (nextCampaignTypeAvailability !== 'enabled') {
      setCampaignType('');
    }

    if (nextObjectiveAvailability !== 'enabled') {
      setObjective('');
      setSelectedObjectives([]);
    }

    if (nextIsGoogleAdsReport) {
      const nextObjectives = nextCampaignType
        ? getMarketingObjectivesForReportType(value, nextCampaignType)
        : [];
      const nextSelectedObjectives = selectedObjectives.filter((selectedObjective) =>
        nextObjectives.includes(selectedObjective)
      );

      setSelectedObjectives(nextSelectedObjectives);
      setObjective(nextSelectedObjectives[0] ?? '');
    } else if (selectedObjectives.length > 0) {
      setSelectedObjectives([]);
    }

    if (nextCampaignTypeAvailability === 'enabled' && nextCampaignType && objective && !nextIsGoogleAdsReport) {
      const nextObjectives = getMarketingObjectivesForReportType(value, nextCampaignType);

      if (!nextObjectives.includes(objective)) {
        setObjective('');
      }
    }

    if (!nextPresetMetricsEnabled) {
      setMetrics([]);
    } else if (nextCampaignTypeAvailability === 'hidden' && nextObjectiveAvailability === 'hidden') {
      setMetrics(toMetricEntries(createMarketingMetricPreset(value)));
    } else if (nextIsGoogleAdsReport && nextCampaignType) {
      setMetrics(toMetricEntries(createMarketingMetricPreset(value, nextCampaignType, selectedObjectives)));
    } else if (!objective) {
      setMetrics([]);
    }
  };

  const handleObjectiveChange = (value: MarketingObjective) => {
    if (objectiveAvailability !== 'enabled') {
      return;
    }

    setObjective(value);

    if (presetMetricsEnabled && resolvedMarketingReportType && resolvedCampaignType) {
      setMetrics(toMetricEntries(createMarketingMetricPreset(resolvedMarketingReportType, resolvedCampaignType, value)));
    }
  };

  const handleGoogleObjectiveToggle = (value: MarketingObjective, checked: boolean) => {
    if (!isGoogleAdsReport || objectiveAvailability !== 'enabled') {
      return;
    }

    setSelectedObjectives((previous) => {
      const nextSelectedObjectives = checked
        ? normalizeMarketingObjectives([...previous, value])
        : previous.filter((selectedObjective) => selectedObjective !== value);

      setObjective(nextSelectedObjectives[0] ?? '');
      return nextSelectedObjectives;
    });
  };

  const handleAddMetric = () => {
    setMetrics((previous) => [
      ...previous,
      {
        id: createMetricEntryId(),
        name: '',
        value: '0',
        unit: 'count',
        locked: false,
        analyticsCategory: 'supporting',
      },
    ]);
  };

  const handleRemoveMetric = (index: number) => {
    setMetrics((previous) =>
      previous.length > 1 ? previous.filter((_, metricIndex) => metricIndex !== index) : previous
    );
  };

  const handleResetMetrics = () => {
    setMetrics(
      presetMetricsEnabled && resolvedMarketingReportType
        ? toMetricEntries(
            createMarketingMetricPreset(
              resolvedMarketingReportType,
              resolvedCampaignType,
              isGoogleAdsReport ? selectedObjectives : objective || undefined
            )
          )
        : []
    );
  };

  const handlePlanItemChange = (index: number, value: string) => {
    setWeeklyPlanItems((previous) => previous.map((item, itemIndex) => (itemIndex === index ? value : item)));
  };

  const handleAddPlanItem = () => {
    setWeeklyPlanItems((previous) => [...previous, '']);
  };

  const handleRemovePlanItem = (index: number) => {
    setWeeklyPlanItems((previous) =>
      previous.length > 1 ? previous.filter((_, itemIndex) => itemIndex !== index) : previous
    );
  };

  const validateRequiredSections = (): string | null => {
    if (isWeeklyPlanMode) {
      return null;
    }

    const filledMetrics = metrics.filter((metric) => metric.name.trim());
    if (filledMetrics.length === 0) {
      return isContentCreationReport
        ? 'Please add at least one publishing app and post count.'
        : 'Please add at least one metric.';
    }

    return null;
  };

  const handleSubmit = async (asDraft: boolean) => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
    }

    setErrorMessage(null);

    const baseValidationError = validateBaseFields();
    if (baseValidationError) {
      setErrorMessage(baseValidationError);
      addToast({
        title: 'Validation Error',
        description: baseValidationError,
        variant: 'error',
      });
      return;
    }

    if (!asDraft) {
      const validationError = validateRequiredSections();
      if (validationError) {
        setErrorMessage(validationError);
        addToast({
          title: 'Validation Error',
          description: validationError,
          variant: 'error',
        });
        return;
      }
    }

    try {
      const payload = buildReportPayload(asDraft);
      const savedImagePaths = getPayloadImagePaths();
      let resolvedReportId = activeReportId;

      if (resolvedReportId) {
        await updateReport.mutateAsync({ id: resolvedReportId, payload });
      } else {
        const response = await createReport.mutateAsync(payload);
        resolvedReportId = response.data.id;
        setActiveReportId(response.data.id);
      }
      cleanUpContentImages(savedImagePaths);

      addToast({
        title: isEditMode ? 'Marketing draft updated' : 'Marketing report saved',
        description: asDraft
          ? isEditMode
            ? 'Draft changes saved successfully'
            : 'Draft saved successfully'
          : isEditMode
            ? 'Draft submitted for review'
            : 'Marketing report submitted for review',
        variant: 'success',
      });

      router.push(`/reports/${resolvedReportId}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to save marketing report';
      setErrorMessage(message);
      addToast({
        title: 'Error',
        description: message,
        variant: 'error',
      });
    }
  };

  if (marketingAccess.isLoading || (isEditMode && isReportLoading && !isFormReady)) {
    return (
      <EmptyState
        icon={<Loader2 className="h-5 w-5 animate-spin" />}
        title={isEditMode ? 'Loading marketing draft' : 'Loading marketing report form'}
        description={
          isEditMode
            ? 'Fetching the draft details before opening the editor.'
            : 'Checking your access before opening the report composer.'
        }
      />
    );
  }

  if (!marketingAccess.canAccess) {
    return (
      <MarketingReportsAccessState
        reason={marketingAccess.reason}
        fallbackHref={marketingAccess.user?.role === 'associate' ? '/associate/dashboard' : '/dashboard'}
      />
    );
  }

  if (isEditMode && reportError) {
    return (
      <EmptyState
        icon={AlertCircle}
        title="Unable to load draft"
        description="Refresh and try again, or go back to your reports list."
        action={{ label: 'Back to reports', onClick: handleBack }}
      />
    );
  }

  if (isEditMode && !report) {
    return (
      <EmptyState
        icon={AlertCircle}
        title="Draft not found"
        description="The requested draft could not be found or you no longer have access to it."
        action={{ label: 'Back to reports', onClick: handleBack }}
      />
    );
  }

  if (isEditMode && report?.status !== 'draft') {
    const existingReportId = report?.id ?? reportId ?? '';

    return (
      <EmptyState
        icon={AlertCircle}
        title="Only drafts can be edited"
        description="This marketing report has already been submitted or reviewed, so it can no longer be edited."
        action={{ label: 'Open report', onClick: () => router.push(`/reports/${existingReportId}`) }}
      />
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon" onClick={handleBack}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <div>
          <PageTitle>
            {isEditMode ? 'Edit Marketing Report Draft' : 'Create Marketing Report'}
          </PageTitle>
        </div>
      </div>

      <form
        className="space-y-6"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit(false);
        }}
      >
        <Tabs
          value={submissionKind}
          onValueChange={(value) => setSubmissionKind(value as MarketingSubmissionKind)}
          className="space-y-6"
        >
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="weekly_summary">Weekly Summary</TabsTrigger>
            <TabsTrigger value="weekly_plan">Weekly Plan</TabsTrigger>
          </TabsList>

          <TabsContent value="weekly_summary" className="mt-0 space-y-6">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <FileText className="h-5 w-5 text-slate-700" />
                  Weekly Spend and Performance Summary
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="space-y-5">
                  <div className="grid gap-5 sm:grid-cols-2">
                    <FormGroup
                      className="sm:col-span-2"
                      label="Report Type"
                      htmlFor="reportType"
                      required
                      showOptional={false}
                      description={selectedMarketingReportType?.description ?? 'Choose the marketing workstream this report covers.'}
                      icon={<FileText className="h-3.5 w-3.5" />}
                    >
                      <Select value={marketingReportType} onValueChange={(value) => handleReportTypeChange(value as MarketingReportType)}>
                        <SelectTrigger id="reportType" className="h-10">
                          <SelectValue placeholder="Select a report type" />
                        </SelectTrigger>
                        <SelectContent>
                          {MARKETING_REPORT_TYPE_OPTIONS.map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </FormGroup>
                    {showCampaignType ? (
                      <FormGroup
                        label="Campaign Type"
                        htmlFor="campaignType"
                        required
                        showOptional={false}
                        description={
                          campaignTypeAvailability === 'disabled'
                            ? 'Campaign type is not available for this report type.'
                            : selectedCampaignType?.description ?? 'Choose the campaign stage to load the matching objectives.'
                        }
                      >
                        <Select value={campaignType} onValueChange={(value) => handleCampaignTypeChange(value as MarketingCampaignType)}>
                          <SelectTrigger id="campaignType" className="h-10" disabled={campaignTypeSelectDisabled}>
                            <SelectValue placeholder={campaignTypeSelectDisabled ? 'Campaign type not available' : 'Select a campaign type'} />
                          </SelectTrigger>
                          {campaignTypeSelectDisabled ? null : (
                            <SelectContent>
                              {availableCampaignTypes.map((option) => (
                                <SelectItem key={option.value} value={option.value}>
                                  {option.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          )}
                        </Select>
                      </FormGroup>
                    ) : null}
                    {showObjective ? (
                      <FormGroup
                        label={isGoogleAdsReport ? 'Objectives' : 'Objective'}
                        htmlFor="objective"
                        required
                        showOptional={false}
                        description={
                          objectiveAvailability === 'disabled'
                            ? 'Objectives are not available for this report type.'
                            : isGoogleAdsReport
                              ? selectedObjectives.length > 0
                                ? `${selectedObjectives.length} objective${selectedObjectives.length === 1 ? '' : 's'} selected for this Google Ads report.`
                                : 'Select one or more objectives after choosing a campaign type.'
                              : selectedObjectiveInfo?.description ?? 'Pick an objective after choosing a campaign type.'
                        }
                      >
                        {isGoogleAdsReport ? (
                          <div className="space-y-3">
                            <div className="grid gap-3 rounded-lg border border-border/60 p-3 sm:grid-cols-2">
                              {objectiveSelectDisabled || (objectiveAvailability === 'enabled' && !campaignType) ? (
                                <p className="text-sm text-muted-foreground sm:col-span-2">
                                  Select a campaign type first to choose one or more objectives.
                                </p>
                              ) : (
                                availableObjectives.map((objectiveValue) => (
                                  <label
                                    key={objectiveValue}
                                    className="flex items-start gap-3 rounded-md border border-border/60 p-3 transition-colors hover:bg-muted/40"
                                  >
                                    <Checkbox
                                      checked={selectedObjectives.includes(objectiveValue)}
                                      onCheckedChange={(checked) => handleGoogleObjectiveToggle(objectiveValue, checked === true)}
                                    />
                                    <div>
                                      <p className="text-sm font-medium text-foreground">
                                        {MARKETING_OBJECTIVE_INFO[objectiveValue].label}
                                      </p>
                                    </div>
                                  </label>
                                ))
                              )}
                            </div>
                            {selectedObjectives.length > 0 ? (
                              <div className="flex flex-wrap gap-2">
                                {selectedObjectives.map((selectedObjective) => (
                                  <Badge key={selectedObjective} variant="secondary" className="rounded-full px-2 py-1 text-[11px] font-medium">
                                    {MARKETING_OBJECTIVE_INFO[selectedObjective].label}
                                  </Badge>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        ) : (
                          <Select
                            value={objective}
                            onValueChange={(value) => handleObjectiveChange(value as MarketingObjective)}
                            disabled={objectiveSelectDisabled || (objectiveAvailability === 'enabled' && !campaignType)}
                          >
                            <SelectTrigger id="objective" className="h-10">
                              <SelectValue placeholder={objectiveSelectDisabled ? 'Objective not available' : 'Select an objective'} />
                            </SelectTrigger>
                            {objectiveSelectDisabled ? null : (
                              <SelectContent>
                                {availableObjectives.map((objectiveValue) => (
                                  <SelectItem key={objectiveValue} value={objectiveValue}>
                                    {MARKETING_OBJECTIVE_INFO[objectiveValue].label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            )}
                          </Select>
                        )}
                      </FormGroup>
                    ) : null}
                    <FormGroup
                      label="Period Start"
                      htmlFor="periodStart"
                      required
                      showOptional={false}
                      icon={<Calendar className="h-3.5 w-3.5" />}
                    >
                      <Input
                        id="periodStart"
                        type="date"
                        value={periodStart}
                        onChange={(event) => setPeriodStart(event.target.value)}
                        required
                        className="h-10"
                      />
                    </FormGroup>
                    <FormGroup
                      label="Period End"
                      htmlFor="periodEnd"
                      required
                      showOptional={false}
                      icon={<Calendar className="h-3.5 w-3.5" />}
                    >
                      <Input
                        id="periodEnd"
                        type="date"
                        value={periodEnd}
                        onChange={(event) => setPeriodEnd(event.target.value)}
                        required
                        className="h-10"
                      />
                    </FormGroup>
                  </div>
                </div>
              </CardContent>
            </Card>

            {isContentCreationReport ? null : (
              <Card>
                <CardHeader>
                  <CardTitle>Total Spend</CardTitle>
                  <CardDescription>
                    Log the full amount spent for this reporting window. Keep efficiency metrics like CPM or CPC inside the metrics section below.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <FormGroup
                    htmlFor="totalSpend"
                    required
                    showOptional={false}
                    description="Use the actual spend for the campaign during this period, in Australian dollars."
                  >
                    <div className="relative">
                      {totalSpendAdornment.prefix ? (
                        <span className="pointer-events-none absolute inset-y-0 left-3 flex w-10 items-center text-sm text-muted-foreground">
                          {totalSpendAdornment.prefix}
                        </span>
                      ) : null}
                      <Input
                        id="totalSpend"
                        type="number"
                        min="0"
                        step="0.01"
                        value={totalSpend}
                        onChange={(event) => setTotalSpend(event.target.value)}
                        placeholder="0.00"
                        className={cn('h-10', totalSpendAdornment.prefix ? NUMERIC_INPUT_PREFIX_PADDING_CLASS : undefined)}
                        required
                      />
                    </div>
                  </FormGroup>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <span>
                    {isContentCreationReport ? 'Contents Published' : 'Metrics'} <span className="text-rose-500">*</span>
                  </span>
                  {presetMetricsEnabled ? (
                    <Badge variant="secondary" className="h-5 rounded-full px-2 text-[11px] font-medium">
                      Preset
                    </Badge>
                  ) : null}
                </CardTitle>
                <CardDescription>
                  {isContentCreationReport
                    ? 'List each platform or app used for posting during this reporting window, together with how many posts were published there.'
                    : presetMetricsEnabled
                      ? showObjective
                        ? 'Recommended metrics are aligned to the selected objective. Preset names stay locked by default, while units can be adjusted from the dropdown when needed.'
                        : 'Recommended metrics are aligned to the standard report template for this report type. Preset names stay locked by default, while units can be adjusted from the dropdown when needed.'
                      : 'This report type does not use preset metrics right now. Add custom metrics manually if needed.'}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {presetMetricsEnabled && showObjective && !objective ? (
                  <p className="text-sm text-muted-foreground">
                    Select an objective to load the recommended preset metrics for this report.
                  </p>
                ) : null}

                {metrics.map((metric, index) => {
                  const metricValueRule = getMetricValueRule(metric.name, metric.unit);
                  const metricUnitOptions = getMetricUnitOptions(metric.unit);
                  const showGroupHeading =
                    metric.groupLabel
                    && metrics[index - 1]?.groupLabel !== metric.groupLabel;

                  return (
                    <div key={metric.id} className="space-y-2">
                      {showGroupHeading ? (
                        <div className="pt-2">
                          <p className="text-sm font-semibold text-foreground">{metric.groupLabel}</p>
                        </div>
                      ) : null}
                      <div
                        className={cn(
                          'grid gap-2 md:items-end',
                          isContentCreationReport
                            ? 'md:grid-cols-[minmax(0,1fr)_140px_40px]'
                            : 'md:grid-cols-[minmax(0,1fr)_140px_104px_40px]'
                        )}
                      >
                        <div className="space-y-1">
                          {index === 0 ? (
                            <Label className="text-xs text-muted-foreground">
                              {isContentCreationReport ? 'Platform / App' : 'Name'}
                            </Label>
                          ) : null}
                          {isContentCreationReport ? (
                            <Select
                              value={metric.name}
                              onValueChange={(value) => handleMetricChange(index, 'name', value)}
                            >
                              <SelectTrigger className="h-10">
                                <SelectValue placeholder="Select an app" />
                              </SelectTrigger>
                              <SelectContent>
                                {CONTENT_CREATION_APP_OPTIONS.map((app) => (
                                  <SelectItem key={app} value={app}>
                                    {app}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          ) : (
                            <Input
                              placeholder="Metric name"
                              value={metric.locked && metric.displayName ? metric.displayName : metric.name}
                              maxLength={200}
                              readOnly={metric.locked}
                              onChange={(event) => handleMetricChange(index, 'name', event.target.value)}
                              className={metric.locked ? 'bg-muted/40 text-muted-foreground' : undefined}
                            />
                          )}
                        </div>
                        <div className="space-y-1">
                          {index === 0 && (
                            <Label className="text-xs text-muted-foreground">
                              {isContentCreationReport ? 'Posts' : 'Value'}
                            </Label>
                          )}
                          <Input
                            type="text"
                            maxLength={100}
                            inputMode={metricValueRule.allowDecimal ? 'decimal' : 'numeric'}
                            value={metric.value}
                            onChange={(event) => handleMetricChange(index, 'value', event.target.value)}
                            onBlur={() => handleMetricBlur(index)}
                          />
                        </div>
                        {isContentCreationReport ? null : (
                          <div className="space-y-1">
                            {index === 0 && <Label className="text-xs text-muted-foreground">Unit</Label>}
                            <Select
                              value={metric.unit}
                              onValueChange={(value) => handleMetricChange(index, 'unit', value)}
                            >
                              <SelectTrigger
                                className={metric.locked ? 'bg-muted/40 text-muted-foreground' : undefined}
                              >
                                <SelectValue placeholder="Select unit" />
                              </SelectTrigger>
                              <SelectContent>
                                {metricUnitOptions.map((unitOption) => (
                                  <SelectItem key={unitOption.value} value={unitOption.value}>
                                    {unitOption.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        )}
                        <div className="flex items-end md:justify-center">
                          {metrics.length > 1 ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label="Remove metric"
                              onClick={() => handleRemoveMetric(index)}
                            >
                              <X className="h-4 w-4" />
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      {isContentCreationReport ? (
                        <div className="space-y-2">
                          <input
                            ref={(element) => {
                              contentImageInputRefs.current[metric.id] = element;
                            }}
                            type="file"
                            accept="image/jpeg,image/png,image/webp"
                            className="sr-only"
                            onChange={(event) => {
                              const file = event.target.files?.[0];
                              if (file) {
                                void handleContentImageUpload(metric.id, file);
                              }
                              event.currentTarget.value = '';
                            }}
                          />
                          {metric.imagePath ? (
                            <div className="relative max-w-2xl">
                              {metric.imagePreviewUrl ? (
                                <div className="overflow-hidden rounded-md border bg-muted">
                                  <img
                                    src={metric.imagePreviewUrl}
                                    alt={`Uploaded ${metric.name || 'app'} content preview`}
                                    className="h-64 w-full object-contain"
                                  />
                                </div>
                              ) : (
                                // Reopened drafts only store the path; load a signed preview for it.
                                <MarketingContentImagePreview
                                  imagePath={metric.imagePath}
                                  alt={`Uploaded ${metric.name || 'app'} content preview`}
                                  className="h-64"
                                />
                              )}
                              <AttachmentDeleteButton
                                variant="overlay"
                                itemKind="image"
                                itemName={`${metric.name || 'Content'} image`}
                                onConfirm={() =>
                                  handleRemoveContentImage(metric.id, metric.imagePath ?? '')
                                }
                              />
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="flex min-h-28 w-full max-w-2xl flex-col items-center justify-center gap-2 rounded-md border border-dashed bg-muted/30 px-4 text-sm text-muted-foreground transition-colors hover:border-primary hover:bg-muted/60"
                              onClick={() => contentImageInputRefs.current[metric.id]?.click()}
                              disabled={uploadingMetricIds.includes(metric.id)}
                            >
                              {uploadingMetricIds.includes(metric.id) ? (
                                <Loader2 className="h-5 w-5 animate-spin" />
                              ) : (
                                <ImagePlus className="h-5 w-5" />
                              )}
                              <span>{uploadingMetricIds.includes(metric.id) ? 'Uploading image...' : 'Add optional image'}</span>
                              <span className="text-xs">JPEG, PNG, or WebP up to 5MB</span>
                            </button>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                <Separator />

                <div className="flex flex-wrap items-center gap-2">
                  {presetMetricsEnabled ? (
                    <Button type="button" variant="outline" size="sm" onClick={handleResetMetrics}>
                      <RotateCcw className="mr-1 h-4 w-4" />
                      {showObjective ? 'Reset to Objective Preset' : 'Reset to Preset'}
                    </Button>
                  ) : null}
                  <Button type="button" variant="outline" size="sm" onClick={handleAddMetric}>
                    <Plus className="mr-1 h-4 w-4" />
                    {isContentCreationReport ? 'Add App' : 'Add Metric'}
                  </Button>
                </div>
              </CardContent>
            </Card>

            {isContentCreationReport ? (
              <Card>
                <CardHeader>
                  <CardTitle>
                    <span>
                      Results <span className="text-rose-500">*</span>
                    </span>
                  </CardTitle>
                  <CardDescription>
                    Describe what the published content achieved during this reporting window.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Textarea
                    id="results"
                    maxLength={5000}
                    value={results}
                    onChange={(event) => setResults(event.target.value)}
                    rows={4}
                    placeholder="Summarize the outcome of the published content, such as reach, engagement, campaign support, or rollout progress..."
                    className="resize-none"
                    required
                  />
                </CardContent>
              </Card>
            ) : null}

            <Card>
              <CardHeader>
                <CardTitle>
                  <span>
                    {isContentCreationReport ? 'Brief Notes / Observations' : 'Observations'} <span className="text-rose-500">*</span>
                  </span>
                </CardTitle>
                <CardDescription>
                  {isContentCreationReport
                    ? 'Capture the context behind the published content, including timing, theme, execution notes, or anything reviewers should know.'
                    : 'Summarize the important changes during this reporting window.'}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Textarea
                  id="notes"
                  maxLength={5000}
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  rows={5}
                  placeholder="Summarize what happened in this campaign period, what changed, and the key context reviewers should know..."
                  className="resize-none"
                  required
                />
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="weekly_plan" className="mt-0 space-y-6">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Calendar className="h-5 w-5 text-slate-700" />
                  Weekly Plan Details
                </CardTitle>
                <CardDescription>
                  Weekly plans use the same reporting dates, then capture each planned step as a separate line item.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="grid gap-5 sm:grid-cols-2">
                  <FormGroup
                    label="Period Start"
                    htmlFor="planPeriodStart"
                    required
                    showOptional={false}
                    icon={<Calendar className="h-3.5 w-3.5" />}
                  >
                    <Input
                      id="planPeriodStart"
                      type="date"
                      value={periodStart}
                      onChange={(event) => setPeriodStart(event.target.value)}
                      required
                      className="h-10"
                    />
                  </FormGroup>
                  <FormGroup
                    label="Period End"
                    htmlFor="planPeriodEnd"
                    required
                    showOptional={false}
                    icon={<Calendar className="h-3.5 w-3.5" />}
                  >
                    <Input
                      id="planPeriodEnd"
                      type="date"
                      value={periodEnd}
                      onChange={(event) => setPeriodEnd(event.target.value)}
                      required
                      className="h-10"
                    />
                  </FormGroup>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>
                  <span>
                    Weekly Plan <span className="text-rose-500">*</span>
                  </span>
                </CardTitle>
                <CardDescription>
                  Add one step per line. Use the add field action when you need another planned task for the week.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {weeklyPlanItems.map((item, index) => (
                  <div key={`weekly-plan-${index}`} className="grid gap-2 md:grid-cols-[minmax(0,1fr)_40px] md:items-end">
                    <div className="space-y-1">
                      {index === 0 ? <Label className="text-xs text-muted-foreground">Plan Item</Label> : null}
                      <Textarea
                        value={item}
                        maxLength={WEEKLY_PLAN_ITEM_MAX_LENGTH}
                        onChange={(event) => handlePlanItemChange(index, event.target.value)}
                        placeholder={`Plan item ${index + 1}`}
                        rows={2}
                        showCounter={false}
                        error={Boolean(weeklyPlanItemErrors[index])}
                        aria-invalid={Boolean(weeklyPlanItemErrors[index])}
                        aria-describedby={`weekly-plan-${index}-limit`}
                        className="min-h-20 resize-y"
                      />
                      <div
                        id={`weekly-plan-${index}-limit`}
                        className={cn(
                          'flex justify-end text-xs',
                          weeklyPlanItemErrors[index] ? 'text-rose-500' : 'text-muted-foreground'
                        )}
                      >
                        {weeklyPlanItemErrors[index]
                          ? weeklyPlanItemErrors[index]
                          : item.length >= WEEKLY_PLAN_ITEM_MAX_LENGTH * 0.8
                            ? `${item.length.toLocaleString()}/${WEEKLY_PLAN_ITEM_MAX_LENGTH.toLocaleString()}`
                            : `Up to ${WEEKLY_PLAN_ITEM_MAX_LENGTH.toLocaleString()} characters`}
                      </div>
                    </div>
                    <div className="flex items-end md:justify-center">
                      {weeklyPlanItems.length > 1 ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label="Remove plan item"
                          onClick={() => handleRemovePlanItem(index)}
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ))}

                <Separator />

                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={handleAddPlanItem}>
                    <Plus className="mr-1 h-4 w-4" />
                    Add Field
                  </Button>
                </div>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>

        {errorMessage && (
          <div className="animate-in slide-in-from-top-2 fade-in flex items-start gap-3 rounded-lg border border-rose-200 bg-rose-50 p-3.5 text-sm text-rose-600 duration-200 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-400">
            <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        <div className="flex items-center justify-end gap-3 border-t border-zinc-200 pb-8 pt-4 dark:border-zinc-800">
          {lastSavedAt && (
            <span className="mr-auto text-xs text-muted-foreground">
              Auto-saved {lastSavedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
          <Button type="button" variant="outline" disabled={isMutating} onClick={() => void handleSubmit(true)}>
            <FileText className="h-4 w-4" />
            {isEditMode ? 'Save Changes' : 'Save Draft'}
          </Button>
          <Button type="submit" disabled={isMutating} className="min-w-[160px]">
            {isMutating ? (
              <span className="flex items-center gap-2">
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                {isEditMode ? 'Updating...' : 'Submitting...'}
              </span>
            ) : (
              <>
                <Send className="h-4 w-4" />
                {isEditMode ? 'Update & Submit' : 'Submit Report'}
              </>
            )}
          </Button>
        </div>
      </form>
    </div>
  );
}
