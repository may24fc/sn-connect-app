import { describe, expect, it } from 'vitest';
import {
  createMarketingMetricPreset,
  getMarketingCampaignTypeOptionsForReportType,
  getMarketingObjectivesForReportType,
  matchesMarketingReportFilters,
  resolveMarketingReportType,
} from '@/lib/report-utils';
import { reportCreateSchema } from '@/lib/schemas/report.schema';

describe('Email Marketing report resolution', () => {
  it.each([
    { marketingReportType: 'email marketing' },
    { marketingReportType: 'email' },
    { campaignName: 'Email Marketing' },
    { primaryChannel: 'Email Marketing' },
  ])('resolves legacy context %# as Email Marketing', (marketingContext) => {
    expect(resolveMarketingReportType(marketingContext)).toBe('Email Marketing');
  });

  it('includes legacy Email Marketing reports when the admin filter is selected', () => {
    expect(
      matchesMarketingReportFilters(
        {
          notes: null,
          marketing_context: { marketingReportType: 'email' },
        },
        { reportType: 'Email Marketing' }
      )
    ).toBe(true);
  });
});

describe('Organic Creation report resolution', () => {
  it('normalizes legacy Content Creation records to Organic Creation', () => {
    expect(resolveMarketingReportType({ marketingReportType: 'Content Creation' })).toBe(
      'Organic Creation'
    );
  });
});

describe('TikTok, LinkedIn, and SEO report hierarchy', () => {
  it('maps funnel stages to the framework objectives', () => {
    expect(getMarketingObjectivesForReportType('TikTok Ads', 'consideration')).toEqual([
      'traffic',
      'video_views',
      'community_interaction',
    ]);
    expect(getMarketingObjectivesForReportType('LinkedIn Ads', 'conversion')).toEqual([
      'lead_generation',
      'website_conversions',
    ]);
    expect(getMarketingCampaignTypeOptionsForReportType('SEO').map((option) => option.value)).toEqual([
      'organic_search',
    ]);
    expect(getMarketingObjectivesForReportType('SEO', 'organic_search')).toEqual([
      'overall_organic_performance',
    ]);
  });

  it('uses platform-specific presets for a shared objective', () => {
    const tiktokLeads = createMarketingMetricPreset('TikTok Ads', 'conversion', 'lead_generation');
    const linkedinLeads = createMarketingMetricPreset('LinkedIn Ads', 'conversion', 'lead_generation');

    expect(tiktokLeads.map((metric) => metric.name)).toContain('Lead-to-MQL Rate');
    expect(linkedinLeads.map((metric) => metric.name)).toContain('Cost per MQL');
    expect(new Set(tiktokLeads.map((metric) => metric.groupLabel))).toEqual(
      new Set(['Volume / Delivery', 'Efficiency / Rates'])
    );
  });

  it('accepts an SEO weekly summary with its campaign type and objective', () => {
    const parsed = reportCreateSchema.safeParse({
      reportType: 'marketing',
      periodStart: '2026-11-24',
      periodEnd: '2026-11-30',
      marketingContext: {
        marketingReportType: 'SEO',
        campaignType: 'organic_search',
        objective: 'overall_organic_performance',
      },
      metrics: [{ metricName: 'Average Position', metricValue: 4.3, metricUnit: 'position' }],
    });

    expect(parsed.success).toBe(true);
  });
});