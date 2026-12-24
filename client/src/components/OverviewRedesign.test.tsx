import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import { Header } from './Header';
import { OverviewView } from './OverviewView';
import type { CommandCentreAnalytics } from '../types';

vi.mock('../api', () => ({
  checkBackendHealth: vi.fn().mockResolvedValue('connected'),
  getApiBase: vi.fn().mockReturnValue(''),
  api: {
    getNotifications: vi.fn(),
    triggerSync: vi.fn(),
    getPosts: vi.fn(),
    getComments: vi.fn(),
    getAnalyticsOverview: vi.fn(),
    getAnalyticsTimeseries: vi.fn(),
    getUnifiedAnalytics: vi.fn(),
    getAutomationExecutions: vi.fn(),
    getCommentEngagementAnalytics: vi.fn(),
    getCommandCentreAnalytics: vi.fn(),
    publishPostNow: vi.fn()
  }
}));

const mockedApi = vi.mocked(api);

function buildSampleCommandCentre(overrides: Partial<CommandCentreAnalytics> = {}): CommandCentreAnalytics {
  return {
    success: true,
    range: '30d',
    granularity: 'daily',
    platform: 'all',
    kpis: {
      connectedAccounts: { total: 3, active: 3, needsReauth: 0, byPlatform: { youtube: 1, instagram: 1, telegram: 1, whatsapp: 0 } },
      postsPublished: { value: 4, previous: 2, changePct: 100 },
      postsScheduled: { value: 2, nextScheduledAt: '2026-12-20T10:00:00.000Z' },
      failedTasks: { value: 1, previous: 0, changePct: null },
      engagement: {
        available: true,
        totalInteractions: 18,
        previousInteractions: 9,
        changePct: 100,
        youtubeChannelViews: 5400,
        commentsCount: 12,
        repliedCommentsCount: 9,
        messagesCount: 6,
        likesAvailable: false,
        sharesAvailable: false,
        viewsAvailable: true
      }
    },
    publishingPerformance: [
      { bucket: '2026-12-09', label: 'Dec 9', total: 2, published: 2, failed: 0, pending: 0, youtube: 1, instagram: 1, facebook: 0, telegram: 0 },
      { bucket: '2026-12-10', label: 'Dec 10', total: 3, published: 2, failed: 1, pending: 0, youtube: 1, instagram: 0, facebook: 0, telegram: 1 }
    ],
    platformDistribution: [
      { platform: 'youtube', label: 'YouTube', postsCount: 3, publishedCount: 2, channelsCount: 1, pct: 60 },
      { platform: 'instagram', label: 'Instagram', postsCount: 1, publishedCount: 1, channelsCount: 1, pct: 20 },
      { platform: 'telegram', label: 'Telegram', postsCount: 1, publishedCount: 1, channelsCount: 1, pct: 20 }
    ],
    engagementOverview: {
      series: [
        { bucket: '2026-12-09', label: 'Dec 9', comments: 5, replies: 4, messages: 2, views: null, likes: null, shares: null },
        { bucket: '2026-12-10', label: 'Dec 10', comments: 7, replies: 5, messages: 4, views: null, likes: null, shares: null }
      ],
      availability: {
        views: { available: true, total: 5400, note: 'YouTube channel views' },
        likes: { available: false, total: null, note: 'Data unavailable' },
        comments: { available: true, total: 12, note: 'Synced comments' },
        shares: { available: false, total: null, note: 'Data unavailable' },
        messages: { available: true, total: 6, note: 'Direct messages' }
      }
    },
    publishingHealth: { published: 4, failed: 1, pending: 2, total: 7 },
    weeklyActivity: [
      { dayIndex: 1, day: 'Mon', published: 2, scheduled: 1, failed: 0, total: 3 },
      { dayIndex: 2, day: 'Tue', published: 1, scheduled: 1, failed: 1, total: 3 },
      { dayIndex: 3, day: 'Wed', published: 1, scheduled: 0, failed: 0, total: 1 },
      { dayIndex: 4, day: 'Thu', published: 0, scheduled: 0, failed: 0, total: 0 },
      { dayIndex: 5, day: 'Fri', published: 0, scheduled: 0, failed: 0, total: 0 },
      { dayIndex: 6, day: 'Sat', published: 0, scheduled: 0, failed: 0, total: 0 },
      { dayIndex: 7, day: 'Sun', published: 0, scheduled: 0, failed: 0, total: 0 }
    ],
    aiCommandCentre: {
      activeAgents: [
        { id: 'comment_agent', name: 'Comment Engagement AI', status: 'active', activeCount: 1, metricLabel: '8 AI replies · 1 pending', route: 'comment-engagement' },
        { id: 'telegram_ai', name: 'Telegram AI Bot', status: 'active', activeCount: 1, metricLabel: '4 AI replies sent', route: 'telegram' },
        { id: 'whatsapp_ai', name: 'WhatsApp AI Desk', status: 'unconfigured', activeCount: 0, metricLabel: '0 active accounts', route: 'whatsapp' },
        { id: 'missions_ai', name: 'Mission Control', status: 'idle', activeCount: 0, metricLabel: '0 active · 1 recent', route: 'missions' }
      ],
      automationStats: { total: 8, success: 7, failed: 1, successRate: 88 },
      recentExecutions: [
        {
          id: 50,
          rule_name: 'Course Link Auto-Reply',
          platform: 'youtube',
          trigger_type: 'contains',
          status: 'success',
          action_taken: 'Sent course link reply',
          error_details: null,
          execution_time_ms: 140,
          created_at: new Date().toISOString()
        }
      ],
      recentCommentReplies: [
        {
          id: 'c-1',
          platform: 'youtube',
          author_name: 'Viewer One',
          text: 'Price please?',
          reply_text: 'Check our pricing page!',
          published_at: new Date().toISOString(),
          created_at: new Date().toISOString()
        }
      ],
      knowledgeSummary: {
        total: 2,
        ready: 2,
        processing: 0,
        failed: 0,
        recentSources: [
          { id: 'kb-1', source_name: 'Catalog.pdf', source_type: 'file', ingestion_status: 'ready', updated_at: new Date().toISOString() }
        ]
      },
      latestErrors: [
        {
          id: 'err-1',
          source: 'Automation',
          platform: 'telegram',
          title: 'Rate limit hit',
          message: 'Retry in 30s',
          timestamp: new Date().toISOString(),
          route: 'automations'
        }
      ]
    },
    platformComparison: [
      {
        platform: 'youtube',
        label: 'YouTube',
        connectedAccounts: 1,
        accountNames: ['Main YT'],
        publishedPosts: 2,
        failedPosts: 0,
        pendingPosts: 1,
        engagementMetricLabel: 'Channel Views',
        engagementValue: 5400,
        commentsCount: 12,
        messagesCount: 0,
        leadsCount: 0,
        recentPost: null,
        availabilityNote: '12 comments synced'
      },
      {
        platform: 'instagram',
        label: 'Instagram',
        connectedAccounts: 1,
        accountNames: ['IG Brand'],
        publishedPosts: 1,
        failedPosts: 0,
        pendingPosts: 0,
        engagementMetricLabel: 'DMs & Comments',
        engagementValue: 4,
        commentsCount: 0,
        messagesCount: 4,
        leadsCount: 1,
        recentPost: null,
        availabilityNote: 'Likes/reach require Meta Insights permissions'
      },
      {
        platform: 'telegram',
        label: 'Telegram',
        connectedAccounts: 1,
        accountNames: ['Community Bot'],
        publishedPosts: 1,
        failedPosts: 1,
        pendingPosts: 1,
        engagementMetricLabel: 'Bot Messages',
        engagementValue: 2,
        commentsCount: 0,
        messagesCount: 2,
        leadsCount: 0,
        recentPost: null,
        availabilityNote: 'Views/likes not exposed by Bot API'
      }
    ],
    recentTimeline: [
      {
        id: 'post-103',
        kind: 'post_failed',
        postId: 103,
        platform: 'telegram',
        accountName: 'Community Bot',
        title: 'Failed Broadcast',
        detail: 'Network timeout',
        status: 'failed',
        timestamp: new Date().toISOString()
      }
    ],
    ...overrides
  };
}

describe('Overview Command Centre & Header Integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.getNotifications.mockResolvedValue({ notifications: [], unreadCount: 2, totalCount: 2 });
    mockedApi.getPosts.mockResolvedValue([]);
    mockedApi.getComments.mockResolvedValue([]);
    mockedApi.getAnalyticsOverview.mockResolvedValue({
      totalComments: 0,
      repliedComments: 0,
      responseRate: 0,
      totalPosts: 0,
      publishedPosts: 0,
      pendingPosts: 0,
      failedPosts: 0,
      totalExecs: 0,
      successExecs: 0,
      failedExecs: 0,
      autoSuccessRate: 100,
      callingLeads: 0,
      completedCalls: 0,
      callDurationMinutes: 0,
      waMessages: 0,
      igMessages: 0,
      tgMessages: 0,
      activeChannels: 0
    });
    mockedApi.getAnalyticsTimeseries.mockResolvedValue([]);
    mockedApi.getUnifiedAnalytics.mockResolvedValue({
      comparisonTable: [],
      totalContentPublished: 0,
      totalLeadsGenerated: 0,
      metricDefinitions: {
        youtubeViews: 'Channel views',
        instagramReach: 'DMs',
        telegramActivity: 'Bot messages'
      }
    });
    mockedApi.getAutomationExecutions.mockResolvedValue([]);
    mockedApi.getCommentEngagementAnalytics.mockResolvedValue(null);
    mockedApi.getCommandCentreAnalytics.mockResolvedValue(buildSampleCommandCentre());
  });

  it('renders compact connection status in Header for connected and disconnected states', () => {
    const { rerender } = render(
      <Header
        title="Overview"
        subtitle="Publishing queue, platform performance, and AI operations summary"
        backendHealth="connected"
        onOpenCopilot={vi.fn()}
        onOpenNewPost={vi.fn()}
        onRefresh={vi.fn()}
      />
    );

    expect(screen.getByRole('status').textContent).toContain('Connected');

    rerender(
      <Header
        title="Overview"
        subtitle="Publishing queue, platform performance, and AI operations summary"
        backendHealth="disconnected"
        onOpenCopilot={vi.fn()}
        onOpenNewPost={vi.fn()}
        onRefresh={vi.fn()}
      />
    );

    expect(screen.getByRole('alert').textContent).toContain('Offline');
  });

  it('supports date range, granularity, and platform filters and displays Data unavailable for unexposed engagement metrics', async () => {
    render(
      <OverviewView
        stats={{ activeChannels: 3, activeRules: 2, totalReplies: 9, pendingScheduled: 2, totalComments: 12 }}
        channels={[]}
        onNavigate={vi.fn()}
      />
    );

    expect(await screen.findByText('Course Link Auto-Reply')).toBeTruthy();
    expect(screen.getByText('Catalog.pdf')).toBeTruthy();
    expect(screen.getByText('Rate limit hit')).toBeTruthy();
    expect(screen.getAllByText('Data unavailable').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: '7D' }));
    await waitFor(() => {
      expect(mockedApi.getCommandCentreAnalytics).toHaveBeenCalledWith({
        range: '7d',
        granularity: 'daily',
        platform: 'all'
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'weekly' }));
    await waitFor(() => {
      expect(mockedApi.getCommandCentreAnalytics).toHaveBeenCalledWith({
        range: '7d',
        granularity: 'weekly',
        platform: 'all'
      });
    });

    const platformGroup = screen.getByRole('group', { name: 'Platform filter' });
    fireEvent.click(platformGroup.querySelector('button:nth-child(2)')!);
    await waitFor(() => {
      expect(mockedApi.getCommandCentreAnalytics).toHaveBeenCalledWith({
        range: '7d',
        granularity: 'weekly',
        platform: 'youtube'
      });
    });
  });

  it('navigates to filtered publishing views when clicking Publishing Health and Platform Distribution chart segments', async () => {
    const onNavigate = vi.fn();

    render(
      <OverviewView
        stats={{ activeChannels: 3, activeRules: 2, totalReplies: 9, pendingScheduled: 2, totalComments: 12 }}
        channels={[]}
        onNavigate={onNavigate}
        onOpenNewPost={vi.fn()}
      />
    );

    expect(await screen.findByText('Publishing Health')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Failed: 1/i }));
    expect(onNavigate).toHaveBeenCalledWith('content-publishing', {
      publishingTab: 'failed',
      platform: 'all'
    });

    fireEvent.click(screen.getByRole('button', { name: /YouTube: 3/i }));
    expect(onNavigate).toHaveBeenCalledWith('content-publishing', {
      publishingTab: 'all',
      platform: 'youtube'
    });
  });

  it('renders attractive empty state with Schedule Post button when queue is empty', async () => {
    const onOpenNewPost = vi.fn();
    mockedApi.getCommandCentreAnalytics.mockResolvedValue(
      buildSampleCommandCentre({
        kpis: {
          connectedAccounts: { total: 0, active: 0, needsReauth: 0, byPlatform: {} },
          postsPublished: { value: 0, previous: 0, changePct: null },
          postsScheduled: { value: 0, nextScheduledAt: null },
          failedTasks: { value: 0, previous: 0, changePct: null },
          engagement: {
            available: false,
            totalInteractions: 0,
            previousInteractions: 0,
            changePct: null,
            youtubeChannelViews: null,
            commentsCount: 0,
            repliedCommentsCount: 0,
            messagesCount: 0,
            likesAvailable: false,
            sharesAvailable: false,
            viewsAvailable: false
          }
        },
        recentTimeline: []
      })
    );

    render(
      <OverviewView
        stats={{ activeChannels: 0, activeRules: 0, totalReplies: 0, pendingScheduled: 0, totalComments: 0 }}
        channels={[]}
        onNavigate={vi.fn()}
        onOpenNewPost={onOpenNewPost}
      />
    );

    expect(await screen.findByText('No upcoming scheduled posts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Schedule Post$/i }));
    expect(onOpenNewPost).toHaveBeenCalled();
  });
});
