import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { INTEGRATION_GUIDES, type IntegrationGuideId } from '../data/integrationGuides';
import { SetupGuideDrawer } from './SetupGuideDrawer';
import { api } from '../api';

vi.mock('../api', () => ({
  getApiBase: () => 'http://localhost:5000/api',
  api: {
    getIntegrationUrls: vi.fn().mockResolvedValue({
      baseOrigin: 'http://localhost:5000',
      youtubeRedirectUri: 'http://localhost:5000/api/auth/youtube/callback',
      instagramRedirectUri: 'http://localhost:5000/api/auth/instagram/callback',
      instagramWebhookUrl: 'http://localhost:5000/api/instagram/webhook',
      whatsappWebhookUrl: 'http://localhost:5000/api/whatsapp/webhook',
      vapiWebhookUrl: 'http://localhost:5000/api/calling/webhook/vapi',
      retellWebhookUrl: 'http://localhost:5000/api/calling/webhook/retell',
      omnidimensionWebhookUrl: 'http://localhost:5000/api/calling/webhook/omnidimension'
    }),
    testIntegration: vi.fn().mockResolvedValue({ success: true, message: 'OK' })
  }
}));

const YOUTUBE_VIDEO_URL =
  'https://drive.google.com/file/d/18EzyaF871O6CdN3BUSDHhpHo-T0dUZvv/view?usp=sharing';
const GMAIL_VIDEO_URL =
  'https://drive.google.com/file/d/18EzyaF871O6CdN3BUSDHhpHo-T0dUZvv/view?usp=sharing';
const TELEGRAM_VIDEO_URL =
  'https://drive.google.com/file/d/14AYFxEUl0xfIqBsuHS8FbYp__qxHjbXr/view?usp=sharing';

describe('SetupGuideDrawer Integration Video Tutorials', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('shows the YouTube setup video card immediately after YouTube instructions and opens in a new tab', async () => {
    render(<SetupGuideDrawer guideId="youtube" onClose={vi.fn()} />);

    await waitFor(() => {
      expect(api.getIntegrationUrls).toHaveBeenCalledTimes(1);
    });

    const card = screen.getByTestId('guide-video-tutorial-card');
    expect(
      screen.getByText("🎥 Don't understand the instructions? Watch the YouTube setup video")
    ).toBeTruthy();

    const link = screen.getByRole('link', { name: /Watch Video Tutorial/i }) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(YOUTUBE_VIDEO_URL);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.getAttribute('rel')).toContain('noreferrer');

    const lastYoutubeStep = screen.getByText('Verify active YouTube API access');
    expect(
      lastYoutubeStep.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    fireEvent.click(link);
    expect(screen.queryByText(/Telegram setup video/i)).toBeNull();
  });

  it('shows the Telegram setup video card immediately after Telegram instructions and opens in a new tab', async () => {
    render(<SetupGuideDrawer guideId="telegram" onClose={vi.fn()} />);

    await waitFor(() => {
      expect(api.getIntegrationUrls).toHaveBeenCalledTimes(1);
    });

    const card = screen.getByTestId('guide-video-tutorial-card');
    expect(
      screen.getByText("🎥 Don't understand the instructions? Watch the Telegram setup video")
    ).toBeTruthy();

    const link = screen.getByRole('link', { name: /Watch Video Tutorial/i }) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(TELEGRAM_VIDEO_URL);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.getAttribute('rel')).toContain('noreferrer');

    const lastTelegramStep = screen.getByText('Connect bot in Connected Accounts or Telegram view');
    expect(
      lastTelegramStep.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    fireEvent.click(link);
    expect(screen.queryByText(/YouTube setup video/i)).toBeNull();
  });

  it('shows Gmail API instructions without mentioning YouTube and places the Gmail video card after instructions', async () => {
    const { container } = render(<SetupGuideDrawer guideId="gmail_email" onClose={vi.fn()} />);

    await waitFor(() => {
      expect(api.getIntegrationUrls).toHaveBeenCalledTimes(1);
    });

    expect(container.textContent).not.toMatch(/youtube/i);
    expect(screen.getByText(/Create your own Google Cloud project & enable Gmail API/i)).toBeTruthy();
    expect(screen.getByText(/Configure the OAuth consent screen & Gmail scopes/i)).toBeTruthy();
    expect(screen.getByText(/Create a Web Application OAuth 2.0 Client ID/i)).toBeTruthy();
    expect(screen.getByText(/Provide your Gmail OAuth credentials & authorize mailboxes/i)).toBeTruthy();

    const card = screen.getByTestId('guide-video-tutorial-card');
    expect(screen.getByText('Need help? Watch the Gmail API setup video.')).toBeTruthy();

    const link = screen.getByRole('link', { name: /Watch Video Tutorial/i }) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(GMAIL_VIDEO_URL);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.getAttribute('rel')).toContain('noreferrer');

    const lastGmailStep = screen.getByText(
      'Provide your Gmail OAuth credentials & authorize mailboxes'
    );
    expect(
      lastGmailStep.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    fireEvent.click(link);
  });

  it('never renders video tutorial cards in any other integration guide', () => {
    const otherGuideIds = (Object.keys(INTEGRATION_GUIDES) as IntegrationGuideId[]).filter(
      (id) => id !== 'youtube' && id !== 'telegram' && id !== 'gmail_email'
    );

    expect(otherGuideIds.length).toBeGreaterThan(0);

    for (const guideId of otherGuideIds) {
      const { unmount } = render(<SetupGuideDrawer guideId={guideId} onClose={vi.fn()} />);
      expect(screen.queryByTestId('guide-video-tutorial-card')).toBeNull();
      expect(screen.queryByRole('link', { name: /Watch Video Tutorial/i })).toBeNull();
      unmount();
    }
  });
});
