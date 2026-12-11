import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import { Sidebar } from './Sidebar';
import { Header } from './Header';
import { OverviewView } from './OverviewView';
import { ContentPublishingView } from './ContentPublishingView';
import { CalendarQueueView } from './CalendarQueueView';
import { AutomationsView } from './AutomationsView';
import { AnalyticsView } from './AnalyticsView';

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
    getYouTubeAnalytics: vi.fn(),
    getInstagramAnalytics: vi.fn(),
    getTelegramAnalytics: vi.fn(),
    getUnifiedAnalytics: vi.fn(),
    publishPostNow: vi.fn(),
    multiPublishPosts: vi.fn(),
    deletePost: vi.fn(),
    getWhatsAppWebStatus: vi.fn(),
    getWhatsAppAccounts: vi.fn(),
    getCommentEngagementComments: vi.fn(),
    getCommentAgentSettings: vi.fn(),
    getCommentEngagementAnalytics: vi.fn(),
    getCommentAutomationCapabilities: vi.fn(),
    getCommentAutomationRules: vi.fn(),
    createCommentAutomationRule: vi.fn(),
    updateCommentAutomationRule: vi.fn(),
    deleteCommentAutomationRule: vi.fn(),
    testCommentAutomationRule: vi.fn(),
    syncCommentChannel: vi.fn(),
    getAutomationCenter: vi.fn(),
    getAutomationTemplates: vi.fn(),
    getAutomationExecutions: vi.fn(),
    getChannels: vi.fn(),
    getKnowledgeSources: vi.fn()
  }
}));

const mockedApi = vi.mocked(api);

describe('SocialManager Restored Navigation & AI Comment Automation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    mockedApi.getNotifications.mockResolvedValue({ notifications: [], unreadCount: 0, totalCount: 0 });
    mockedApi.getPosts.mockResolvedValue([
      {
        id: 101,
        channel_id: 1,
        platform: 'youtube',
        channel_name: 'Main Channel',
        title: 'Scheduled Guitar Lesson',
        content: 'New lesson drops tomorrow',
        scheduled_at: '2026-12-20T10:00:00.000Z',
        status: 'pending',
        is_draft: 0
      },
      {
        id: 103,
        channel_id: 3,
        platform: 'telegram',
        channel_name: 'Community Updates',
        title: 'Failed Broadcast',
        content: 'Weekly community roundup',
        scheduled_at: '2026-12-02T10:00:00.000Z',
        status: 'failed',
        error_message: 'Network timeout',
        is_draft: 0
      }
    ] as any);
    mockedApi.getComments.mockResolvedValue([]);
    mockedApi.getAnalyticsOverview.mockResolvedValue({
      totalComments: 12,
      repliedComments: 9,
      responseRate: 75,
      totalPosts: 2,
      publishedPosts: 0,
      pendingPosts: 1,
      failedPosts: 1,
      totalExecs: 8,
      successExecs: 7,
      failedExecs: 1,
      autoSuccessRate: 88,
      callingLeads: 5,
      completedCalls: 4,
      callDurationMinutes: 12,
      waMessages: 2,
      igMessages: 4,
      tgMessages: 6,
      activeChannels: 3
    });
    mockedApi.getAnalyticsTimeseries.mockResolvedValue([
      { date: '2026-12-09', label: 'Dec 9', comments: 3, posts: 1, activity: 2, leads: 1 }
    ]);
    mockedApi.getYouTubeAnalytics.mockResolvedValue({
      channels: [{ id: 1, name: 'Main Channel', subscribers: '1.2K', totalViews: 5400, totalVideos: 18 }],
      metrics: { totalPublished: 1, failedUploads: 0, totalComments: 12, repliedComments: 9, responseRate: 75 },
      topVideos: []
    });
    mockedApi.getInstagramAnalytics.mockResolvedValue({
      channels: [],
      metrics: { totalPublished: 1, failedPosts: 0, totalDMs: 4, inboundDMs: 2, outboundDMs: 2, leadsCaptured: 0 },
      notice: 'Meta Insights unavailable',
      recentPosts: []
    });
    mockedApi.getTelegramAnalytics.mockResolvedValue({
      channels: [],
      metrics: { totalPublished: 1, failedPosts: 1, totalMessages: 6, inboundMessages: 4, outboundMessages: 2, leadsCaptured: 0 },
      notice: 'Telegram Bot API telemetry'
    });
    mockedApi.getUnifiedAnalytics.mockResolvedValue({
      comparisonTable: [
        { platform: 'YouTube', publishedCount: 1, failedCount: 0, leadsGenerated: 2, interactionMetricName: 'Channel Views', interactionValue: 5400 }
      ],
      totalContentPublished: 3,
      totalLeadsGenerated: 2,
      metricDefinitions: {
        youtubeViews: 'Channel views',
        instagramReach: 'DMs only',
        telegramActivity: 'Bot messages'
      }
    });
    mockedApi.getCommentEngagementComments.mockResolvedValue([]);
    mockedApi.getCommentAgentSettings.mockResolvedValue([
      {
        channel: { id: 'ch-yt', platform: 'youtube', display_name: 'Main YouTube', status: 'active' },
        settings: {
          channel_id: 'ch-yt',
          autonomy_mode: 'autonomous',
          confidence_threshold: 0.85,
          max_daily_replies: 50,
          reply_cooldown_seconds: 30,
          allowed_intents: ['link_request', 'general_question'],
          blocked_topics: [],
          supported_languages: ['en'],
          quiet_hours: { enabled: false, startHour: 22, endHour: 7 },
          emergency_paused: false,
          escalation_rules: {}
        }
      }
    ] as any);
    mockedApi.getCommentAutomationCapabilities.mockResolvedValue({
      channels: [
        {
          id: 'ch-yt',
          platform: 'youtube',
          display_name: 'Main YouTube',
          status: 'active',
          capabilities: {
            platform: 'youtube',
            provider: 'youtube',
            monitoring: true,
            publicReply: true,
            privateDm: false,
            privateDmReason: 'YouTube Data API v3 only supports public comment replies; private DMs to commenters are unavailable.'
          }
        }
      ],
      posts: [
        { id: 'post-1', channel_id: 'ch-yt', platform: 'youtube', title: 'Guitar Masterclass Short', status: 'published' }
      ]
    });
    mockedApi.getCommentAutomationRules.mockResolvedValue([]);
    mockedApi.getKnowledgeSources.mockResolvedValue({
      sources: [
        { id: 'kb-1', source_name: 'Course Brochure.pdf', ingestion_status: 'ready' }
      ],
      summary: { total: 1, processed: 1, processing: 0, failed: 0 },
      pagination: { limit: 50, offset: 0, hasMore: false }
    } as any);
    mockedApi.getAutomationCenter.mockResolvedValue({
      summary: {
        pendingTelegramJobs: 0,
        failedTelegramJobs: 0,
        enabledNotificationRules: 0,
        defaultTelegramDestination: 'Not set',
        pendingSocialPosts: 1,
        failedSocialPosts: 1
      },
      telegramAi: {
        name: 'Telegram AI Bot Auto-Reply',
        enabled: true,
        trigger: 'Incoming private/group messages',
        destination: 'Active Telegram bot',
        aiRepliesCount: 4,
        lastExecution: null,
        nextExecution: 'Real-time polling'
      },
      telegramBroadcasts: [],
      telegramScheduled: [],
      scheduledSocialPosts: []
    });
    mockedApi.getAutomationTemplates.mockResolvedValue([]);
    mockedApi.getAutomationExecutions.mockResolvedValue([]);
  });

  it('restores all 18 modules in Sidebar navigation while removing duplicate Copilot button', () => {
    const onSelectTab = vi.fn();
    render(<Sidebar currentTab="overview" onSelectTab={onSelectTab} onOpenCopilot={vi.fn()} />);

    const restoredModules = [
      'Overview',
      'Content & Publishing',
      'Calendar & Queue',
      'Unified Inbox',
      'Comment Agent AI',
      'Social Media Automation',
      'Analytics',
      'Knowledge Hub',
      'Telegram Bot & Hub',
      'WhatsApp Automation',
      'Email Automation',
      'AI Calling Agent',
      'Leads & CRM',
      'Mission Control',
      'Connected Accounts',
      'Notifications',
      'Activity Log',
      'Settings'
    ];

    for (const label of restoredModules) {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(screen.getByRole('button', { name: new RegExp(`^${escaped}(\\s+AI)?$`, 'i') })).toBeTruthy();
    }

    // Duplicate Copilot button removed from Sidebar footer since Header exposes Ask Copilot
    expect(screen.queryByRole('button', { name: /AI Copilot/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Mission Control$/i }));
    expect(onSelectTab).toHaveBeenCalledWith('missions');
  });

  it('removes duplicate + Lead button from Header while preserving calling notifications filter and primary controls', () => {
    render(
      <Header
        title="Overview"
        subtitle="Workspace summary"
        onOpenNewPost={vi.fn()}
        onOpenCopilot={vi.fn()}
        onRefresh={vi.fn()}
      />
    );

    expect(screen.queryByRole('button', { name: /\+ Lead/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Schedule Post/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Ask Copilot/i })).toBeTruthy();

    fireEvent.click(screen.getByTitle(/In-App Notification Center/i));
    expect(screen.getByRole('button', { name: /^calling$/i })).toBeTruthy();
  });

  it('keeps Overview concise and retries failed posts in place', async () => {
    render(
      <OverviewView
        stats={{ activeChannels: 3, activeRules: 2, totalReplies: 9, pendingScheduled: 1, totalComments: 12 }}
        channels={[
          { id: 1, platform: 'youtube', display_name: 'Main Channel', status: 'connected' },
          { id: 2, platform: 'instagram', display_name: 'IG Studio', status: 'connected' },
          { id: 3, platform: 'telegram', display_name: 'Community Updates', status: 'connected' }
        ] as any}
        onNavigate={vi.fn()}
      />
    );

    expect(await screen.findByText('Failed Broadcast')).toBeTruthy();
    expect(screen.queryByText(/Command Center/i)).toBeNull();

    mockedApi.publishPostNow.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: /^Retry$/i }));
    await waitFor(() => {
      expect(mockedApi.publishPostNow).toHaveBeenCalledWith(103);
    });
    expect(mockedApi.multiPublishPosts).not.toHaveBeenCalled();
  });

  it('fixes failed post retry in Content & Publishing and supports Calendar & Queue actions', async () => {
    mockedApi.publishPostNow.mockResolvedValue(undefined);
    mockedApi.deletePost.mockResolvedValue(undefined);

    const samplePost = {
      id: 205,
      channel_id: 2,
      platform: 'instagram',
      channel_name: 'IG Studio',
      title: 'Product Photo',
      content: 'Caption here',
      scheduled_at: '2026-12-03T10:00:00.000Z',
      status: 'failed',
      is_draft: 0
    };

    const { unmount } = render(
      <ContentPublishingView posts={[samplePost] as any} channels={[]} onRefresh={vi.fn()} />
    );
    fireEvent.click(screen.getByRole('button', { name: /^Retry$/i }));
    await waitFor(() => {
      expect(mockedApi.publishPostNow).toHaveBeenCalledWith(205);
    });
    unmount();

    render(
      <CalendarQueueView
        posts={[{ ...samplePost, id: 301, status: 'pending' }] as any}
        channels={[]}
        onRefresh={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(mockedApi.deletePost).toHaveBeenCalledWith(301);
    });
  });

  it('provides Link Automation builder, honest DM capability notices, Knowledge Hub binding, and Rule Testing inside Social Media Automation', async () => {
    mockedApi.createCommentAutomationRule.mockResolvedValue({ id: 'rule-new', name: 'Send Guitar Link' });
    mockedApi.testCommentAutomationRule.mockResolvedValue({
      success: true,
      dryRun: true,
      analysis: { intent: 'link_request', sentiment: 'positive', language: 'en', confidence: 0.96, knowledge_gaps: [] },
      matchedRule: { id: 'draft-preview', name: 'Send Guitar Link', rule_type: 'link_automation', matchReason: 'intent:link_request', destination_url: 'https://sneharmony.com/course' },
      replyText: 'Hi Sample Commenter! Here is the link you asked for: https://sneharmony.com/course',
      knowledgeSources: [{ id: 'hub:kb-1', title: 'Course Brochure.pdf', category: 'knowledge_hub' }],
      delivery: { deliveryChannel: 'public_reply', fallbackUsed: false, supported: true, capabilities: {} as any },
      policy: { decision: 'auto_publish_candidate', recommendedAction: 'publish_via_tool_gateway', requiresApproval: false, riskLevel: 'LOW', reasons: [] }
    });

    render(<AutomationsView rules={[]} onRefresh={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /Comment Automation/i }));
    expect(await screen.findByText(/New Comment Automation Rule/i)).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/e\.g\. Send Course Link/i), {
      target: { value: 'Send Guitar Link' }
    });
    fireEvent.change(screen.getByPlaceholderText(/https:\/\/yourdomain\.com\/offer/i), {
      target: { value: 'https://sneharmony.com/course' }
    });

    // Selecting Private DM triggers honest warning for YouTube channel
    fireEvent.change(screen.getByLabelText(/Reply Delivery Channel/i), {
      target: { value: 'private_dm' }
    });
    expect(await screen.findByText(/YouTube Data API v3 only supports public comment replies/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Reply Delivery Channel/i), {
      target: { value: 'public_reply' }
    });

    // Save rule
    fireEvent.click(screen.getByRole('button', { name: /^Save Rule$/i }));
    await waitFor(() => {
      expect(mockedApi.createCommentAutomationRule).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Send Guitar Link',
          rule_type: 'link_automation',
          destination_url: 'https://sneharmony.com/course',
          autonomy_mode: 'autonomous'
        })
      );
    });

    // Test rule before activating
    fireEvent.click(screen.getByRole('button', { name: /Test Before Activating/i }));
    fireEvent.click(screen.getByRole('button', { name: /Run Rule & LLM Dry-Run/i }));
    expect(await screen.findByText('auto_publish_candidate')).toBeTruthy();
    expect(screen.getByText(/https:\/\/sneharmony\.com\/course/)).toBeTruthy();
  });

  it('displays real social metrics alongside restored Calling and Leads telemetry in Analytics', async () => {
    render(<AnalyticsView />);

    expect(await screen.findByText('5,400')).toBeTruthy();
    expect(screen.getByText('Combined Social Metrics Coverage')).toBeTruthy();
    expect(screen.getByText(/Voice AI & Messaging/i)).toBeTruthy();
    expect(screen.getAllByText('Unavailable').length).toBeGreaterThanOrEqual(3);

    fireEvent.click(screen.getByRole('button', { name: /Unified Analytics/i }));
    expect(screen.getByText('Total Leads Generated')).toBeTruthy();
  });
});
