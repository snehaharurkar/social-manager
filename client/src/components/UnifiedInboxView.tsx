import React, { useState, useEffect } from 'react';
import {
  Sparkles,
  MessageSquare,
  Send,
  MessageCircle
} from 'lucide-react';
import type { CommentItem } from '../types';
import { CommentEngagementView } from './CommentEngagementView';
import { InboxView } from './InboxView';
import { TelegramView } from './TelegramView';
import { WhatsAppView } from './WhatsAppView';
import { api } from '../api';

export type UnifiedInboxChannel = 'comment-agent' | 'comments-stream' | 'telegram' | 'whatsapp';

interface UnifiedInboxViewProps {
  comments: CommentItem[];
  onRefresh: () => void;
  onNavigate?: (tab: string) => void;
  initialChannel?: UnifiedInboxChannel;
}

export const UnifiedInboxView: React.FC<UnifiedInboxViewProps> = ({
  comments,
  onRefresh,
  onNavigate,
  initialChannel = 'comment-agent'
}) => {
  const [channelTab, setChannelTab] = useState<UnifiedInboxChannel>(initialChannel);
  const [waConnected, setWaConnected] = useState<boolean | null>(null);

  useEffect(() => {
    setChannelTab(initialChannel);
  }, [initialChannel]);

  useEffect(() => {
    api.getWhatsAppAccounts()
      .then((res) => setWaConnected((res?.accounts || []).some((a) => a.status === 'active')))
      .catch(() => setWaConnected(null));
  }, []);

  const unrepliedCount = comments.filter(c => c.replied === 0).length;

  return (
    <div className="p-6 md:p-8 max-w-7xl mx-auto space-y-5">
      {/* Header + Channel Switcher */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 border-b border-slate-200/80 pb-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 tracking-tight">Unified Inbox &amp; Comment Engagement</h1>
          <p className="text-xs text-slate-500 mt-1">
            Sync comments and messages, review AI-assisted replies, approve drafts, and track reply history across social channels.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1 bg-slate-100 p-1 rounded-xl text-xs font-semibold">
          <button
            type="button"
            onClick={() => setChannelTab('comment-agent')}
            className={`px-3 py-1.5 rounded-lg transition flex items-center gap-1.5 ${
              channelTab === 'comment-agent'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Comment Automation &amp; Approvals</span>
          </button>

          <button
            type="button"
            onClick={() => setChannelTab('comments-stream')}
            className={`px-3 py-1.5 rounded-lg transition flex items-center gap-1.5 ${
              channelTab === 'comments-stream'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span>Comments Stream</span>
            {unrepliedCount > 0 && (
              <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-indigo-100 text-indigo-700 font-bold">
                {unrepliedCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setChannelTab('telegram')}
            className={`px-3 py-1.5 rounded-lg transition flex items-center gap-1.5 ${
              channelTab === 'telegram'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Send className="w-3.5 h-3.5" />
            <span>Telegram</span>
          </button>

          <button
            type="button"
            onClick={() => setChannelTab('whatsapp')}
            className={`px-3 py-1.5 rounded-lg transition flex items-center gap-1.5 ${
              channelTab === 'whatsapp'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <MessageCircle className="w-3.5 h-3.5" />
            <span>WhatsApp</span>
            {waConnected === false && (
              <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-slate-200 text-slate-600 font-medium">
                Standby
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Active Inbox Panel */}
      {channelTab === 'comment-agent' && (
        <CommentEngagementView onNavigate={onNavigate} embedded />
      )}

      {channelTab === 'comments-stream' && (
        <InboxView comments={comments} onRefresh={onRefresh} onNavigate={onNavigate} />
      )}

      {channelTab === 'telegram' && (
        <TelegramView initialTab="conversations" />
      )}

      {channelTab === 'whatsapp' && (
        <WhatsAppView initialTab="inbox" />
      )}
    </div>
  );
};
