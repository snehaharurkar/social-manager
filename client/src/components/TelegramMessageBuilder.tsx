import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  Bot,
  Calendar,
  CheckCircle2,
  Clock,
  FileText,
  Film,
  FolderOpen,
  HelpCircle,
  Image as ImageIcon,
  Link2,
  Loader2,
  MessageSquare,
  Plus,
  Radio,
  Save,
  Send,
  Sparkles,
  Trash2,
  Upload,
  Users
} from 'lucide-react';
import { api } from '../api';
import type { TelegramBotAccount, TelegramDestination, TelegramMediaItem, TelegramMessageDraft } from '../types';
import { MultiFileUploader } from './MultiFileUploader';

interface InlineButtonDraft {
  text: string;
  actionType: 'url' | 'callback';
  value: string;
}

interface DeliveryResultItem {
  destinationId?: number | null;
  label?: string;
  chatId: string;
  botChannelId?: string | null;
  status: 'sent' | 'failed';
  messageId?: number | string;
  error?: string;
}

interface TelegramMessageBuilderProps {
  defaultChatId?: string;
  bots?: TelegramBotAccount[];
  destinations?: TelegramDestination[];
  conversations?: Array<{
    id: number | string;
    chat_id: string;
    bot_channel_id?: string | null;
    first_name?: string | null;
    last_name?: string | null;
    username?: string | null;
    source?: string | null;
  }>;
  selectedBotId?: string;
  onSuccess?: (msg: string) => void;
  onError?: (msg: string) => void;
}

export const TelegramMessageBuilder: React.FC<TelegramMessageBuilderProps> = ({
  defaultChatId = '',
  bots = [],
  destinations = [],
  conversations = [],
  selectedBotId = '',
  onSuccess,
  onError
}) => {
  const [messageType, setMessageType] = useState<'text' | 'photo' | 'video' | 'document' | 'poll' | 'quiz'>('text');
  const [sendMode, setSendMode] = useState<'now' | 'schedule' | 'broadcast'>('now');
  const [botChannelId, setBotChannelId] = useState<string>(
    selectedBotId && selectedBotId !== 'all' ? selectedBotId : bots[0]?.id || ''
  );
  const [targetMode, setTargetMode] = useState<'private' | 'destinations' | 'manual'>(
    conversations.length > 0 ? 'private' : destinations.length > 0 ? 'destinations' : 'manual'
  );
  const [selectedDestinationIds, setSelectedDestinationIds] = useState<number[]>(() =>
    destinations.length > 0 ? [destinations[0].id] : []
  );
  const [chatId, setChatId] = useState(defaultChatId);
  const [audience, setAudience] = useState<'subscribers' | 'channel' | 'selected_destinations' | 'all'>('subscribers');
  const [targetStatus, setTargetStatus] = useState('all');
  const [deliveryResults, setDeliveryResults] = useState<DeliveryResultItem[]>([]);

  useEffect(() => {
    if (selectedBotId && selectedBotId !== 'all') {
      setBotChannelId(selectedBotId);
    } else if (!botChannelId && bots.length > 0) {
      setBotChannelId(bots[0].id);
    }
  }, [selectedBotId, bots]);

  const availableDestinations = useMemo(() => {
    if (!botChannelId) return destinations;
    const matched = destinations.filter(d => d.bot_channel_id === botChannelId);
    return matched.length > 0 ? matched : destinations;
  }, [destinations, botChannelId]);

  const availablePrivateChats = useMemo(() => {
    return conversations.filter((conv) => {
      const cid = String(conv.chat_id || '').trim();
      if (!cid || cid.startsWith('-')) return false;
      if (!botChannelId) return true;
      return !conv.bot_channel_id || conv.bot_channel_id === botChannelId;
    });
  }, [conversations, botChannelId]);

  useEffect(() => {
    if (targetMode === 'private' && availablePrivateChats.length > 0) {
      const hasCurrent = availablePrivateChats.some((c) => String(c.chat_id) === String(chatId));
      if (!hasCurrent) {
        setChatId(String(availablePrivateChats[0].chat_id));
      }
      return;
    }
    if (availablePrivateChats.length > 0 && !chatId) {
      setChatId(String(availablePrivateChats[0].chat_id));
    }
    if (availableDestinations.length > 0 && selectedDestinationIds.length === 0) {
      setSelectedDestinationIds([availableDestinations[0].id]);
    }
    if (targetMode === 'destinations' && destinations.length === 0) {
      setTargetMode(availablePrivateChats.length > 0 ? 'private' : 'manual');
    } else if (targetMode === 'private' && availablePrivateChats.length === 0 && conversations.length === 0) {
      setTargetMode(destinations.length > 0 ? 'destinations' : 'manual');
    }
  }, [availableDestinations.length, availablePrivateChats.length, destinations.length, conversations.length, targetMode]);

  const toggleDestinationId = (id: number) => {
    setSelectedDestinationIds(prev =>
      prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
    );
  };

  // Text / Media fields
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [mediaUrl, setMediaUrl] = useState('');
  const [mediaItems, setMediaItems] = useState<TelegramMediaItem[]>([]);
  const [linkUrl, setLinkUrl] = useState('');
  const [disableLinkPreview, setDisableLinkPreview] = useState(false);

  // Keyboard Builder State
  const [keyboardType, setKeyboardType] = useState<'none' | 'inline' | 'reply'>('none');
  const [buttonRows, setButtonRows] = useState<InlineButtonDraft[][]>([
    [{ text: 'Visit Website', actionType: 'url', value: 'https://' }]
  ]);
  const [oneTimeReplyKeyboard, setOneTimeReplyKeyboard] = useState(true);

  // Poll / Quiz State
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState<string[]>(['Option A', 'Option B']);
  const [isAnonymous, setIsAnonymous] = useState(true);
  const [allowsMultipleAnswers, setAllowsMultipleAnswers] = useState(false);
  const [correctOptionId, setCorrectOptionId] = useState(0);
  const [quizExplanation, setQuizExplanation] = useState('');
  const [openPeriod, setOpenPeriod] = useState<number>(0);
  const [allowAddingOptions, setAllowAddingOptions] = useState(false);
  const [shuffleOptions, setShuffleOptions] = useState(false);
  const [hideResultsUntilClose, setHideResultsUntilClose] = useState(false);

  // Schedule State
  const [scheduledAt, setScheduledAt] = useState(() => {
    const dt = new Date(Date.now() + 3600000);
    return new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  });
  const [repeatInterval, setRepeatInterval] = useState<'none' | 'daily' | 'weekly'>('none');

  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [loadingDrafts, setLoadingDrafts] = useState(false);
  const [drafts, setDrafts] = useState<TelegramMessageDraft[]>([]);
  const [activeDraftId, setActiveDraftId] = useState<number | null>(null);
  const [draftName, setDraftName] = useState('');
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const hasLoadedInitialDraftRef = useRef(false);

  const isPollOrQuiz = messageType === 'poll' || messageType === 'quiz';

  const applyDraftToForm = (draft: TelegramMessageDraft) => {
    setActiveDraftId(draft.id ?? null);
    setDraftName(draft.draftName || '');
    setMessageType(draft.messageType || 'text');
    setSendMode(draft.sendMode || 'now');
    if (draft.botChannelId) setBotChannelId(draft.botChannelId);
    setTargetMode(draft.targetMode || (destinations.length > 0 ? 'destinations' : 'manual'));
    setSelectedDestinationIds(Array.isArray(draft.destinationIds) ? draft.destinationIds : []);
    setChatId(draft.chatId ?? defaultChatId);
    setAudience(draft.audience || 'subscribers');
    setTargetStatus(draft.targetStatus || 'all');
    setTitle(draft.title || '');
    setContent(draft.content || '');
    setMediaUrl(draft.mediaUrl || '');
    setMediaItems(
      Array.isArray(draft.mediaItems) && draft.mediaItems.length > 0
        ? draft.mediaItems
        : draft.mediaUrl
          ? [{
              url: draft.mediaUrl,
              type: draft.messageType === 'video' ? 'video' : draft.messageType === 'document' ? 'document' : 'photo',
              name: draft.mediaUrl.split('/').pop() || 'media'
            }]
          : []
    );
    setLinkUrl(draft.linkUrl || '');
    setDisableLinkPreview(Boolean(draft.disableLinkPreview));
    setKeyboardType(draft.keyboardType || 'none');
    setButtonRows(
      Array.isArray(draft.buttonRows) && draft.buttonRows.length > 0
        ? draft.buttonRows
        : [[{ text: 'Visit Website', actionType: 'url', value: 'https://' }]]
    );
    setOneTimeReplyKeyboard(Boolean(draft.oneTimeReplyKeyboard));
    if (draft.pollConfig) {
      setPollQuestion(draft.pollConfig.question || '');
      setPollOptions(
        Array.isArray(draft.pollConfig.options) && draft.pollConfig.options.length >= 2
          ? draft.pollConfig.options
          : ['Option A', 'Option B']
      );
      setIsAnonymous(draft.pollConfig.isAnonymous !== false);
      setAllowsMultipleAnswers(Boolean(draft.pollConfig.allowsMultipleAnswers));
      setCorrectOptionId(Number(draft.pollConfig.correctOptionId || 0));
      setQuizExplanation(draft.pollConfig.explanation || '');
      setOpenPeriod(Number(draft.pollConfig.openPeriod || 0));
      setAllowAddingOptions(Boolean(draft.pollConfig.allowAddingOptions));
      setShuffleOptions(Boolean(draft.pollConfig.shuffleOptions));
      setHideResultsUntilClose(Boolean(draft.pollConfig.hideResultsUntilClose));
    }
    if (draft.scheduledAt) setScheduledAt(draft.scheduledAt);
    if (draft.repeatInterval) setRepeatInterval(draft.repeatInterval);
  };

  const resetBuilderToNewDraft = () => {
    setActiveDraftId(null);
    setDraftName('');
    setMessageType('text');
    setSendMode('now');
    setTitle('');
    setContent('');
    setMediaUrl('');
    setMediaItems([]);
    setLinkUrl('');
    setDisableLinkPreview(false);
    setKeyboardType('none');
    setButtonRows([[{ text: 'Visit Website', actionType: 'url', value: 'https://' }]]);
    setOneTimeReplyKeyboard(false);
    setPollQuestion('');
    setPollOptions(['Option A', 'Option B']);
    setStatusMsg(null);
  };

  useEffect(() => {
    let cancelled = false;
    setLoadingDrafts(true);
    api
      .getTelegramDrafts(botChannelId || undefined)
      .then((list: TelegramMessageDraft[]) => {
        if (cancelled) return;
        setDrafts(list);
        if (!hasLoadedInitialDraftRef.current && list.length > 0) {
          hasLoadedInitialDraftRef.current = true;
          applyDraftToForm(list[0]);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingDrafts(false);
      });
    return () => {
      cancelled = true;
    };
  }, [botChannelId]);

  const insertCourseEnquiryMenuPreset = () => {
    setKeyboardType('inline');
    setButtonRows([
      [
        { text: 'Course Details', actionType: 'callback', value: 'menu:course_details' },
        { text: 'Fees', actionType: 'callback', value: 'menu:fees_payment' }
      ],
      [
        { text: 'Online Classes', actionType: 'callback', value: 'menu:online_classes' },
        { text: 'Class Timings', actionType: 'callback', value: 'menu:class_timings' }
      ],
      [
        { text: 'About Company', actionType: 'callback', value: 'menu:about_company' },
        { text: '🌐 Explore All Courses', actionType: 'url', value: 'https://virajetechcontent.netlify.app/' }
      ],
      [
        { text: 'Talk to Human', actionType: 'callback', value: 'cmd_human' },
        { text: 'Main Menu', actionType: 'callback', value: 'cmd_menu' }
      ]
    ]);
  };

  const handleSaveDraft = async () => {
    setStatusMsg(null);
    const replyMarkup = buildReplyMarkupPayload();
    const pollConfig = isPollOrQuiz
      ? {
          question: pollQuestion.trim(),
          options: pollOptions.map(o => o.trim()).filter(Boolean),
          isAnonymous,
          allowsMultipleAnswers: messageType === 'quiz' ? false : allowsMultipleAnswers,
          correctOptionId: messageType === 'quiz' ? correctOptionId : undefined,
          explanation: messageType === 'quiz' ? quizExplanation.trim() : undefined,
          openPeriod: openPeriod >= 5 ? openPeriod : undefined,
          allowAddingOptions,
          shuffleOptions,
          hideResultsUntilClose,
          introMediaUrl: mediaUrl.trim() || undefined
        }
      : null;

    setSavingDraft(true);
    try {
      const saved: TelegramMessageDraft = await api.saveTelegramDraft({
        id: activeDraftId || undefined,
        botChannelId: botChannelId || '',
        draftName: draftName.trim() || title.trim() || pollQuestion.trim() || content.trim().slice(0, 40) || 'Saved Message Draft',
        messageType,
        sendMode,
        targetMode,
        destinationIds: selectedDestinationIds,
        chatId: chatId.trim(),
        audience,
        targetStatus,
        title: title.trim(),
        content: content.trim(),
        mediaUrl: mediaUrl.trim(),
        mediaItems,
        linkUrl: linkUrl.trim(),
        disableLinkPreview,
        keyboardType,
        buttonRows,
        oneTimeReplyKeyboard,
        replyMarkup,
        pollConfig,
        scheduledAt,
        repeatInterval
      });
      setActiveDraftId(saved.id ?? null);
      setDraftName(saved.draftName || '');
      setDrafts(prev => {
        const filtered = prev.filter(d => d.id !== saved.id);
        return [saved, ...filtered];
      });
      const okMsg = `Saved configuration "${saved.draftName}" as a draft without sending.`;
      setStatusMsg({ type: 'ok', text: okMsg });
      onSuccess?.(okMsg);
    } catch (err: any) {
      const errMsg = err.message || 'Failed to save draft';
      setStatusMsg({ type: 'err', text: errMsg });
      onError?.(errMsg);
    } finally {
      setSavingDraft(false);
    }
  };

  const handleDeleteDraft = async (id: number) => {
    try {
      await api.deleteTelegramDraft(id);
      setDrafts(prev => prev.filter(d => d.id !== id));
      if (activeDraftId === id) {
        setActiveDraftId(null);
      }
      setStatusMsg({ type: 'ok', text: 'Deleted saved draft.' });
    } catch (err: any) {
      setStatusMsg({ type: 'err', text: err.message || 'Failed to delete draft' });
    }
  };

  const effectiveTelegramMediaItems = useMemo<TelegramMediaItem[]>(() => {
    if (mediaItems.length > 0) return mediaItems;
    const cleanUrl = mediaUrl.trim();
    if (!cleanUrl) return [];
    const inferredType: 'photo' | 'video' | 'document' =
      messageType === 'video' || /\.(mp4|mov|avi|mkv|webm|m4v)(\?|$)/i.test(cleanUrl)
        ? 'video'
        : messageType === 'document' || /\.(pdf|docx?|xlsx?|csv|txt|zip)(\?|$)/i.test(cleanUrl)
          ? 'document'
          : 'photo';
    return [{ url: cleanUrl, type: inferredType, name: cleanUrl.split('/').pop() || 'media' }];
  }, [mediaItems, mediaUrl, messageType]);

  const telegramBatchNotices = useMemo(() => {
    const notices: string[] = [];
    if (effectiveTelegramMediaItems.length > 1) {
      const hasVisual = effectiveTelegramMediaItems.some((m) => m.type === 'photo' || m.type === 'video');
      const hasDocument = effectiveTelegramMediaItems.some((m) => m.type === 'document');
      if (hasVisual && hasDocument) {
        notices.push(
          'Telegram does not allow mixing documents with photos or videos inside a single media group. Visual media and documents will be sent in separate compatible batches.'
        );
      }
      if (effectiveTelegramMediaItems.length > 10) {
        notices.push('Telegram media groups support at most 10 items per group; files will be split into multiple batches.');
      }
      if (keyboardType !== 'none') {
        notices.push('Telegram sendMediaGroup does not support inline/reply keyboards directly; buttons will be sent in a follow-up message.');
      }
    }
    return notices;
  }, [effectiveTelegramMediaItems, keyboardType]);

  const handleFileUpload = async (file: File) => {
    setUploading(true);
    setStatusMsg(null);
    try {
      const uploaded = await api.uploadMedia(file);
      const nextType: 'photo' | 'video' | 'document' =
        uploaded.mediaType === 'video' ? 'video' : uploaded.mediaType === 'image' ? 'photo' : 'document';
      const nextItem: TelegramMediaItem = {
        url: uploaded.url,
        type: nextType,
        name: uploaded.originalName || file.name,
        mimeType: uploaded.mimeType,
        size: uploaded.size
      };
      setMediaItems(prev => {
        const next = [...prev, nextItem];
        setMediaUrl(next[0]?.url || uploaded.url);
        return next;
      });
    } catch (err: any) {
      setStatusMsg({ type: 'err', text: err.message || 'Upload failed' });
    } finally {
      setUploading(false);
    }
  };

  const buildReplyMarkupPayload = () => {
    if (keyboardType === 'none') return null;
    const rows = buttonRows
      .map(row =>
        row
          .filter(btn => btn.text.trim())
          .map(btn =>
            keyboardType === 'inline'
              ? btn.actionType === 'url'
                ? { text: btn.text.trim(), url: btn.value.trim() || 'https://t.me' }
                : { text: btn.text.trim(), callback_data: btn.value.trim() || btn.text.trim().slice(0, 32) }
              : { text: btn.text.trim() }
          )
      )
      .filter(r => r.length > 0);
    if (rows.length === 0) return null;
    return {
      type: keyboardType,
      rows,
      oneTime: oneTimeReplyKeyboard,
      isPersistent: keyboardType === 'reply' ? !oneTimeReplyKeyboard : undefined,
      resize: true
    };
  };

  const addButtonRow = () => {
    setButtonRows(prev => [...prev, [{ text: '', actionType: 'callback', value: 'cmd_help' }]]);
  };

  const addButtonToRow = (rowIdx: number) => {
    setButtonRows(prev =>
      prev.map((row, i) =>
        i === rowIdx ? [...row, { text: '', actionType: 'callback', value: 'cmd_help' }] : row
      )
    );
  };

  const updateButton = (rowIdx: number, btnIdx: number, patch: Partial<InlineButtonDraft>) => {
    setButtonRows(prev =>
      prev.map((row, ri) =>
        ri === rowIdx ? row.map((b, bi) => (bi === btnIdx ? { ...b, ...patch } : b)) : row
      )
    );
  };

  const removeButton = (rowIdx: number, btnIdx: number) => {
    setButtonRows(prev =>
      prev
        .map((row, ri) => (ri === rowIdx ? row.filter((_, bi) => bi !== btnIdx) : row))
        .filter(row => row.length > 0)
    );
  };

  const addPollOption = () => {
    if (pollOptions.length >= 12) return;
    setPollOptions(prev => [...prev, `Option ${prev.length + 1}`]);
  };

  const removePollOption = (idx: number) => {
    if (pollOptions.length <= 2) return;
    setPollOptions(prev => prev.filter((_, i) => i !== idx));
    if (correctOptionId >= pollOptions.length - 1) {
      setCorrectOptionId(0);
    }
  };

  const handleSubmit = async () => {
    setStatusMsg(null);
    setDeliveryResults([]);
    const cleanTarget = targetMode === 'private' ? chatId.trim() : (chatId.trim() || defaultChatId.trim());
    const useDestinationList =
      sendMode !== 'broadcast' &&
      targetMode === 'destinations' &&
      availableDestinations.length > 0;
    const replyMarkup = buildReplyMarkupPayload();

    if (isPollOrQuiz) {
      if (!pollQuestion.trim()) {
        setStatusMsg({ type: 'err', text: 'Please enter a poll question (1-300 characters).' });
        return;
      }
      const validOpts = pollOptions.map(o => o.trim()).filter(Boolean);
      if (validOpts.length < 2) {
        setStatusMsg({ type: 'err', text: 'Telegram polls require at least 2 non-empty options.' });
        return;
      }
    } else if (!content.trim() && !title.trim() && !mediaUrl.trim()) {
      setStatusMsg({ type: 'err', text: 'Please enter message content or attach media.' });
      return;
    }

    if ((messageType === 'photo' || messageType === 'video' || messageType === 'document') && !mediaUrl.trim()) {
      setStatusMsg({ type: 'err', text: `Please upload or specify a ${messageType} file/URL.` });
      return;
    }

    if (sendMode !== 'broadcast') {
      if (useDestinationList && selectedDestinationIds.length === 0) {
        setStatusMsg({ type: 'err', text: 'Select at least one registered channel/group or switch to Manual Chat ID.' });
        return;
      }
      if (!useDestinationList && !cleanTarget) {
        setStatusMsg({ type: 'err', text: 'Target Chat ID or Channel ID is required.' });
        return;
      }
    }

    if (sendMode === 'broadcast' && audience === 'selected_destinations' && selectedDestinationIds.length === 0) {
      setStatusMsg({ type: 'err', text: 'Select at least one channel or group for this broadcast.' });
      return;
    }

    const pollConfig = isPollOrQuiz
      ? {
          question: pollQuestion.trim(),
          options: pollOptions.map(o => o.trim()).filter(Boolean),
          isAnonymous,
          allowsMultipleAnswers: messageType === 'quiz' ? false : allowsMultipleAnswers,
          correctOptionId: messageType === 'quiz' ? correctOptionId : undefined,
          explanation: messageType === 'quiz' ? quizExplanation.trim() : undefined,
          openPeriod: openPeriod >= 5 ? openPeriod : undefined,
          allowAddingOptions,
          shuffleOptions,
          hideResultsUntilClose,
          introMediaUrl: mediaUrl.trim() || undefined
        }
      : null;

    setSubmitting(true);
    try {
      let successText = '';
      if (sendMode === 'now') {
        const res = await api.sendInteractiveTelegram({
          botChannelId: botChannelId || undefined,
          destinationIds: useDestinationList ? selectedDestinationIds : undefined,
          chatId: !useDestinationList ? cleanTarget : undefined,
          messageType,
          title: title.trim(),
          content: content.trim(),
          mediaUrl: effectiveTelegramMediaItems[0]?.url || mediaUrl.trim(),
          mediaItems: effectiveTelegramMediaItems,
          linkUrl: linkUrl.trim(),
          disableLinkPreview,
          replyMarkup,
          pollConfig
        });
        if (Array.isArray(res.results)) {
          setDeliveryResults(res.results);
        }
        if (!res.success) {
          throw new Error(res.error || `Delivery failed for all ${res.total || selectedDestinationIds.length} target(s).`);
        }
        const total = res.total ?? 1;
        const sentCount = res.sentCount ?? 1;
        successText =
          total > 1
            ? `Delivered ${messageType} to ${sentCount}/${total} Telegram destination(s)!`
            : `Sent ${messageType} to Telegram (${res.results?.[0]?.label || cleanTarget})!`;
      } else if (sendMode === 'schedule') {
        if (!scheduledAt) {
          throw new Error('Select a scheduled date and time.');
        }
        const res = await api.createScheduledTelegramMessage({
          title: isPollOrQuiz ? pollQuestion.trim() : title.trim() || content.trim().slice(0, 40),
          botChannelId: botChannelId || undefined,
          destinationIds: useDestinationList ? selectedDestinationIds : undefined,
          chatId: !useDestinationList ? cleanTarget : undefined,
          messageType,
          content: content.trim(),
          mediaUrl: effectiveTelegramMediaItems[0]?.url || mediaUrl.trim(),
          mediaItems: effectiveTelegramMediaItems,
          linkUrl: linkUrl.trim(),
          disableLinkPreview,
          replyMarkup,
          pollConfig,
          scheduledAt: new Date(scheduledAt).toISOString(),
          repeatInterval
        });
        const count =
          res?.count ||
          (Array.isArray(res?.items) ? res.items.length : useDestinationList ? selectedDestinationIds.length : 1);
        successText = `Scheduled ${count} Telegram delivery item${count > 1 ? 's' : ''} in queue!`;
      } else {
        const res = await api.broadcastTelegramRich({
          title: title.trim() || (isPollOrQuiz ? pollQuestion.trim() : ''),
          content: content.trim(),
          botChannelId: botChannelId || undefined,
          destinationIds:
            (audience === 'selected_destinations' || audience === 'all' || audience === 'channel') && selectedDestinationIds.length > 0
              ? selectedDestinationIds
              : undefined,
          audience,
          targetStatus,
          messageType,
          mediaUrl: effectiveTelegramMediaItems[0]?.url || mediaUrl.trim(),
          mediaItems: effectiveTelegramMediaItems,
          linkUrl: linkUrl.trim(),
          disableLinkPreview,
          replyMarkup,
          pollConfig
        });
        if (Array.isArray(res.results)) {
          setDeliveryResults(res.results);
        }
        successText = `Broadcast delivered to ${res.count} of ${res.totalTargets} targets!`;
      }

      setStatusMsg({ type: 'ok', text: successText });
      onSuccess?.(successText);
    } catch (err: any) {
      const msg = err.message || 'Failed to send Telegram payload';
      setStatusMsg({ type: 'err', text: msg });
      onError?.(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const validOptionsPreview = pollOptions.map(o => o.trim()).filter(Boolean);

  return (
    <div className="space-y-5">
      {/* Saved Drafts & Configuration Bar */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1">
            <FolderOpen className="w-3.5 h-3.5 text-sky-600" /> Saved Configurations
          </span>
          <select
            aria-label="Saved Configurations"
            value={activeDraftId ? String(activeDraftId) : ''}
            onChange={e => {
              const id = Number(e.target.value);
              const found = drafts.find(d => d.id === id);
              if (found) applyDraftToForm(found);
            }}
            className="px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-medium min-w-[180px]"
          >
            <option value="">
              {loadingDrafts ? 'Loading saved drafts...' : drafts.length > 0 ? 'Select a saved draft...' : 'No saved drafts yet'}
            </option>
            {drafts.map(d => (
              <option key={d.id} value={d.id}>
                {d.draftName} ({d.messageType})
              </option>
            ))}
          </select>
          <input
            type="text"
            aria-label="Draft Name"
            value={draftName}
            onChange={e => setDraftName(e.target.value)}
            placeholder="Draft name (optional)..."
            className="px-3 py-1.5 rounded-xl border border-slate-200 text-xs min-w-[170px]"
          />
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={resetBuilderToNewDraft}
            className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700"
          >
            New Draft
          </button>
          {activeDraftId && (
            <button
              type="button"
              onClick={() => handleDeleteDraft(activeDraftId)}
              className="px-2.5 py-1.5 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-xs font-semibold text-rose-700 flex items-center gap-1"
              title="Delete Selected Draft"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Delete
            </button>
          )}
        </div>
      </div>

      {statusMsg && (
        <div
          className={`p-3 rounded-xl border text-xs font-medium flex items-center gap-2 ${
            statusMsg.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          {statusMsg.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          )}
          <span>{statusMsg.text}</span>
        </div>
      )}

      {/* Delivery Mode & Message Type Bar */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">1. Message Format</span>
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5">
            {[
              { id: 'text', label: 'Text', icon: MessageSquare },
              { id: 'photo', label: 'Image', icon: ImageIcon },
              { id: 'video', label: 'Video', icon: Film },
              { id: 'document', label: 'Doc', icon: FileText },
              { id: 'poll', label: 'Poll', icon: BarChart3 },
              { id: 'quiz', label: 'Quiz', icon: HelpCircle }
            ].map(item => {
              const Icon = item.icon;
              const active = messageType === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setMessageType(item.id as any)}
                  className={`py-2 px-2 rounded-xl border text-xs font-semibold flex flex-col items-center gap-1 transition ${
                    active
                      ? 'bg-sky-50 border-sky-400 text-sky-900 shadow-2xs'
                      : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-white'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  <span className="text-[11px]">{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">2. Delivery Mode</span>
          <div className="grid grid-cols-3 gap-2">
            {[
              { id: 'now', label: 'Send Now', icon: Send },
              { id: 'schedule', label: 'Schedule', icon: Clock },
              { id: 'broadcast', label: 'Broadcast', icon: Radio }
            ].map(m => {
              const Icon = m.icon;
              const active = sendMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setSendMode(m.id as any)}
                  className={`py-2.5 px-3 rounded-xl border text-xs font-semibold flex items-center justify-center gap-1.5 transition ${
                    active
                      ? 'bg-slate-900 border-slate-900 text-white shadow-2xs'
                      : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-white'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Main Split: Visual Controls + Live Telegram Preview */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
          {/* Bot & Multi-Destination Configuration */}
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-semibold text-slate-700 block mb-1 flex items-center gap-1">
                  <Bot className="w-3.5 h-3.5 text-sky-600" /> Sending Bot
                </label>
                {bots.length > 0 ? (
                  <select
                    value={botChannelId}
                    onChange={e => setBotChannelId(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-medium"
                  >
                    {bots.map(b => (
                      <option key={b.id} value={b.id}>
                        {b.custom_label || b.display_name} ({b.username ? `@${b.username.replace(/^@/, '')}` : b.id})
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="px-3 py-2 rounded-xl border border-dashed border-slate-300 bg-white text-[11px] text-slate-500">
                    Using legacy default Telegram bot
                  </div>
                )}
              </div>

              {sendMode === 'broadcast' ? (
                <div>
                  <label className="text-xs font-semibold text-slate-700 block mb-1 flex items-center gap-1">
                    <Users className="w-3.5 h-3.5 text-sky-600" /> Broadcast Audience
                  </label>
                  <select
                    value={audience}
                    onChange={e => setAudience(e.target.value as any)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-medium"
                  >
                    <option value="subscribers">Subscribed Bot Users / Leads</option>
                    <option value="selected_destinations">Selected Channels &amp; Groups</option>
                    <option value="channel">All Bot Channels / Groups</option>
                    <option value="all">Channels + All Subscribers</option>
                  </select>
                </div>
              ) : (
                <div>
                  <label className="text-xs font-semibold text-slate-700 block mb-1">Target Mode</label>
                  <div className="grid grid-cols-3 gap-1.5">
                    <button
                      type="button"
                      disabled={availablePrivateChats.length === 0}
                      onClick={() => {
                        setTargetMode('private');
                        if (availablePrivateChats.length > 0) {
                          setChatId(String(availablePrivateChats[0].chat_id));
                        }
                      }}
                      className={`px-2 py-2 rounded-xl border text-[11px] font-semibold transition ${
                        targetMode === 'private' && availablePrivateChats.length > 0
                          ? 'bg-sky-600 border-sky-600 text-white'
                          : 'bg-white border-slate-200 text-slate-600 disabled:opacity-50'
                      }`}
                    >
                      Private Bot ({availablePrivateChats.length})
                    </button>
                    <button
                      type="button"
                      disabled={destinations.length === 0}
                      onClick={() => setTargetMode('destinations')}
                      className={`px-2 py-2 rounded-xl border text-[11px] font-semibold transition ${
                        targetMode === 'destinations' && destinations.length > 0
                          ? 'bg-sky-600 border-sky-600 text-white'
                          : 'bg-white border-slate-200 text-slate-600 disabled:opacity-50'
                      }`}
                    >
                      Channels ({availableDestinations.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setTargetMode('manual')}
                      className={`px-2 py-2 rounded-xl border text-[11px] font-semibold transition ${
                        targetMode === 'manual' || (destinations.length === 0 && availablePrivateChats.length === 0)
                          ? 'bg-sky-600 border-sky-600 text-white'
                          : 'bg-white border-slate-200 text-slate-600'
                      }`}
                    >
                      Manual ID
                    </button>
                  </div>
                </div>
              )}
            </div>

            {sendMode === 'broadcast' && audience !== 'channel' && audience !== 'selected_destinations' && (
              <div>
                <label className="text-xs font-semibold text-slate-700 block mb-1">Lead Status Filter</label>
                <select
                  value={targetStatus}
                  onChange={e => setTargetStatus(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-medium"
                >
                  <option value="all">All Leads</option>
                  <option value="new">New Leads Only</option>
                  <option value="contacted">Contacted</option>
                  <option value="escalated">Escalated</option>
                </select>
              </div>
            )}

            {((sendMode !== 'broadcast' && targetMode === 'destinations' && availableDestinations.length > 0) ||
              (sendMode === 'broadcast' &&
                (audience === 'selected_destinations' || audience === 'all' || audience === 'channel') &&
                availableDestinations.length > 0)) && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-slate-700">
                    Select Target Channels &amp; Groups ({selectedDestinationIds.length}/{availableDestinations.length})
                  </span>
                  <div className="flex items-center gap-2 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setSelectedDestinationIds(availableDestinations.map(d => d.id))}
                      className="text-sky-700 font-semibold hover:underline"
                    >
                      Select All
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedDestinationIds([])}
                      className="text-slate-500 font-semibold hover:underline"
                    >
                      Clear
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-40 overflow-y-auto pr-1">
                  {availableDestinations.map(dest => {
                    const checked = selectedDestinationIds.includes(dest.id);
                    return (
                      <label
                        key={dest.id}
                        className={`flex items-start gap-2 p-2 rounded-xl border cursor-pointer transition text-xs ${
                          checked
                            ? 'bg-sky-50 border-sky-400 text-sky-950'
                            : 'bg-white border-slate-200 text-slate-700 hover:border-slate-300'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleDestinationId(dest.id)}
                          className="mt-0.5 rounded text-sky-600"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-semibold truncate">{dest.label}</div>
                          <div className="text-[10px] text-slate-500 flex items-center gap-1.5">
                            <span className="uppercase font-bold">{dest.dest_type}</span>
                            <span className="truncate font-mono">{dest.chat_id}</span>
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            {sendMode !== 'broadcast' && targetMode === 'private' && availablePrivateChats.length > 0 && (
              <div>
                <label className="text-xs font-semibold text-slate-700 block mb-1">
                  Target Private Bot Conversation
                </label>
                <select
                  value={chatId}
                  onChange={e => setChatId(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-200 bg-white text-xs font-medium"
                >
                  {availablePrivateChats.map(conv => {
                    const displayName = [conv.first_name, conv.last_name].filter(Boolean).join(' ')
                      || (conv.username ? `@${conv.username}` : `User ${conv.chat_id}`);
                    return (
                      <option key={conv.id || conv.chat_id} value={conv.chat_id}>
                        {displayName} ({conv.chat_id})
                      </option>
                    );
                  })}
                </select>
              </div>
            )}

            {sendMode !== 'broadcast' && targetMode === 'manual' && (
              <div>
                <label className="text-xs font-semibold text-slate-700 block mb-1">
                  Target Channel / Group / User Chat ID
                </label>
                <input
                  type="text"
                  value={chatId}
                  onChange={e => setChatId(e.target.value)}
                  placeholder={defaultChatId || '@channel_username or -100...'}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-200 bg-white text-xs outline-none focus:border-sky-500"
                />
              </div>
            )}

            {sendMode === 'schedule' && (
              <div className="grid grid-cols-2 gap-2 pt-1">
                <div>
                  <label className="text-xs font-semibold text-slate-700 block mb-1">Run At</label>
                  <input
                    type="datetime-local"
                    value={scheduledAt}
                    onChange={e => setScheduledAt(e.target.value)}
                    className="w-full px-2.5 py-2 rounded-xl border border-slate-200 bg-white text-xs"
                  />
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-700 block mb-1">Repeat</label>
                  <select
                    value={repeatInterval}
                    onChange={e => setRepeatInterval(e.target.value as any)}
                    className="w-full px-2.5 py-2 rounded-xl border border-slate-200 bg-white text-xs"
                  >
                    <option value="none">One-Time</option>
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                  </select>
                </div>
              </div>
            )}
          </div>

          {/* Poll / Quiz Specific Builder */}
          {isPollOrQuiz ? (
            <div className="space-y-4 border-t border-slate-100 pt-3">
              <div>
                <div className="flex justify-between mb-1">
                  <label className="text-xs font-semibold text-slate-700">
                    {messageType === 'quiz' ? 'Quiz Question *' : 'Poll Question *'}
                  </label>
                  <span className="text-[11px] font-mono text-slate-400">{pollQuestion.length}/300</span>
                </div>
                <input
                  type="text"
                  maxLength={300}
                  value={pollQuestion}
                  onChange={e => setPollQuestion(e.target.value)}
                  placeholder={messageType === 'quiz' ? 'e.g. Which guitar chord has 3 fingers?' : 'e.g. What topic should our next workshop cover?'}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs outline-none focus:border-sky-500"
                />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-slate-700">
                    Answer Options ({pollOptions.length}/12)
                    {messageType === 'quiz' && <span className="text-emerald-600 ml-1.5 font-normal">— select the correct option</span>}
                  </label>
                  {pollOptions.length < 12 && (
                    <button
                      type="button"
                      onClick={addPollOption}
                      className="text-xs font-semibold text-sky-600 hover:text-sky-800 flex items-center gap-1"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add Option
                    </button>
                  )}
                </div>

                {pollOptions.map((opt, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    {messageType === 'quiz' && (
                      <input
                        type="radio"
                        name="correctQuizOpt"
                        checked={correctOptionId === idx}
                        onChange={() => setCorrectOptionId(idx)}
                        title="Mark as correct quiz answer"
                        className="text-emerald-600"
                      />
                    )}
                    <input
                      type="text"
                      maxLength={100}
                      value={opt}
                      onChange={e =>
                        setPollOptions(prev => prev.map((v, i) => (i === idx ? e.target.value : v)))
                      }
                      placeholder={`Option ${idx + 1} (max 100 chars)`}
                      className="flex-1 px-3 py-1.5 rounded-xl border border-slate-200 text-xs outline-none focus:border-sky-500"
                    />
                    {pollOptions.length > 2 && (
                      <button
                        type="button"
                        onClick={() => removePollOption(idx)}
                        className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>

              {messageType === 'quiz' && (
                <div>
                  <label className="text-xs font-semibold text-slate-700 block mb-1">
                    Quiz Explanation (shown after voting, optional, max 200 chars)
                  </label>
                  <input
                    type="text"
                    maxLength={200}
                    value={quizExplanation}
                    onChange={e => setQuizExplanation(e.target.value)}
                    placeholder="Explain why the selected answer is right..."
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs outline-none"
                  />
                </div>
              )}

              {/* Poll Configuration Grid */}
              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-semibold text-slate-700 block mb-1">Auto-Close Duration</label>
                    <select
                      value={openPeriod}
                      onChange={e => setOpenPeriod(Number(e.target.value))}
                      className="w-full px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs"
                    >
                      <option value={0}>Keep Open (No Auto-Close)</option>
                      <option value={60}>1 Minute</option>
                      <option value={300}>5 Minutes</option>
                      <option value={3600}>1 Hour</option>
                      <option value={86400}>24 Hours</option>
                      <option value={604800}>7 Days</option>
                    </select>
                  </div>
                  <div className="flex flex-col justify-center gap-1.5 text-xs">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={isAnonymous}
                        onChange={e => setIsAnonymous(e.target.checked)}
                      />
                      <span>Anonymous Voting</span>
                    </label>
                    {messageType === 'poll' && (
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={allowsMultipleAnswers}
                          onChange={e => setAllowsMultipleAnswers(e.target.checked)}
                        />
                        <span>Allow Multiple Answers</span>
                      </label>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap gap-4 text-[11px] text-slate-600 pt-1 border-t border-slate-200">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={shuffleOptions}
                      onChange={e => setShuffleOptions(e.target.checked)}
                    />
                    <span>Shuffle Options</span>
                  </label>
                  {messageType === 'poll' && (
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={allowAddingOptions}
                        onChange={e => setAllowAddingOptions(e.target.checked)}
                      />
                      <span>Allow Voter Option Suggestions</span>
                    </label>
                  )}
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={hideResultsUntilClose}
                      onChange={e => setHideResultsUntilClose(e.target.checked)}
                    />
                    <span>Hide Results Until Closed</span>
                  </label>
                </div>
              </div>
            </div>
          ) : (
            /* Standard / Media Message Fields */
            <div className="space-y-3 border-t border-slate-100 pt-3">
              <div>
                <label className="text-xs font-semibold text-slate-700 block mb-1">Bold Headline (optional)</label>
                <input
                  type="text"
                  value={title}
                  onChange={e => setTitle(e.target.value)}
                  placeholder="Optional title rendered bold at the top..."
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs outline-none focus:border-sky-500"
                />
              </div>

              <div>
                <div className="flex justify-between mb-1">
                  <label className="text-xs font-semibold text-slate-700">Message / Caption</label>
                  <span className="text-[11px] font-mono text-slate-400">
                    {content.length} / {messageType === 'text' ? '4096' : '1024'}
                  </span>
                </div>
                <textarea
                  rows={4}
                  value={content}
                  onChange={e => setContent(e.target.value)}
                  placeholder="Write your Telegram message... Supports {name} personalization in Broadcast mode."
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs outline-none focus:border-sky-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-semibold text-slate-700 flex items-center gap-1 mb-1">
                    <Link2 className="w-3.5 h-3.5 text-slate-400" /> Link URL (optional)
                  </label>
                  <input
                    type="url"
                    value={linkUrl}
                    onChange={e => setLinkUrl(e.target.value)}
                    placeholder="https://..."
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs outline-none"
                  />
                </div>
                <div className="flex items-end pb-2">
                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={disableLinkPreview}
                      onChange={e => setDisableLinkPreview(e.target.checked)}
                    />
                    <span>Disable Telegram Web Link Preview</span>
                  </label>
                </div>
              </div>
            </div>
          )}

          {/* Media Attachment (single OR multi-file Telegram Media Groups) */}
          {(messageType === 'photo' || messageType === 'video' || messageType === 'document' || isPollOrQuiz) && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-700">
                  {isPollOrQuiz
                    ? 'Optional Companion Media (sent directly before poll)'
                    : `Attach ${messageType.toUpperCase()} Files (supports multiple) *`}
                </span>
                {(mediaUrl || mediaItems.length > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      setMediaUrl('');
                      setMediaItems([]);
                    }}
                    className="text-[11px] text-rose-600 hover:underline"
                  >
                    Clear All
                  </button>
                )}
              </div>

              <MultiFileUploader
                compact
                ariaLabel={`Upload Telegram ${messageType} files`}
                multiple={!isPollOrQuiz}
                maxFiles={isPollOrQuiz ? 1 : 20}
                maxFileSizeBytes={50 * 1024 * 1024}
                accept={
                  messageType === 'photo'
                    ? '.jpg,.jpeg,.png,.webp,.gif,.mp4,.mov,.pdf,.docx,.txt,image/*,video/*,.pdf,.docx,.txt'
                    : messageType === 'video'
                      ? '.mp4,.mov,.avi,.mkv,.webm,.m4v,.jpg,.jpeg,.png,.webp,video/*,image/*'
                      : undefined
                }
                hint={
                  isPollOrQuiz
                    ? 'Single companion photo, video, or document (max 50 MB)'
                    : 'Select multiple photos/videos (up to 10/album) or documents (sent separately from visual media)'
                }
                platformWarnings={telegramBatchNotices}
                uploadHandler={async (file, onProgress) => {
                  const uploaded = typeof api.uploadMediaWithProgress === 'function'
                    ? await api.uploadMediaWithProgress(file, onProgress)
                    : await api.uploadMedia(file);
                  return uploaded;
                }}
                onUploaded={(uploadedResults) => {
                  const nextItems: TelegramMediaItem[] = uploadedResults.map((u: any) => ({
                    url: u.url,
                    type: u.mediaType === 'video' ? 'video' : u.mediaType === 'image' ? 'photo' : 'document',
                    name: u.originalName || u.filename || 'file',
                    mimeType: u.mimeType,
                    size: u.size
                  }));
                  setMediaItems(nextItems);
                  setMediaUrl(nextItems[0]?.url || '');
                }}
              />

              {mediaItems.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
                  <span className="font-semibold text-sky-700">
                    {mediaItems.length} file{mediaItems.length === 1 ? '' : 's'} ready:
                  </span>
                  {mediaItems.map((m, idx) => (
                    <span
                      key={`${m.url}-${idx}`}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-slate-200"
                    >
                      <span className="uppercase text-[10px] font-bold text-sky-600">{m.type}</span>
                      <span className="max-w-[130px] truncate">{m.name || m.url}</span>
                      <button
                        type="button"
                        onClick={() => {
                          const next = mediaItems.filter((_, i) => i !== idx);
                          setMediaItems(next);
                          setMediaUrl(next[0]?.url || '');
                        }}
                        className="text-slate-400 hover:text-rose-600"
                        aria-label={`Remove ${m.name || 'media'}`}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="flex gap-2">
                <input
                  type="text"
                  value={mediaUrl}
                  onChange={e => {
                    const nextUrl = e.target.value;
                    setMediaUrl(nextUrl);
                    if (mediaItems.length <= 1) {
                      setMediaItems(
                        nextUrl.trim()
                          ? [{ url: nextUrl.trim(), type: messageType === 'video' ? 'video' : messageType === 'document' ? 'document' : 'photo', name: nextUrl.split('/').pop() || 'media' }]
                          : []
                      );
                    }
                  }}
                  placeholder="Or paste /uploads/... or https://..."
                  className="flex-1 px-3 py-2 rounded-lg border border-slate-200 bg-white text-xs outline-none"
                />
              </div>
            </div>
          )}

          {/* Interactive Keyboard Builder */}
          <div className="p-4 bg-sky-50/60 border border-sky-200 rounded-xl space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-sky-900">Interactive Buttons / Keyboard</span>
                <button
                  type="button"
                  onClick={insertCourseEnquiryMenuPreset}
                  className="px-2 py-0.5 rounded-md bg-white border border-sky-300 text-[10px] font-semibold text-sky-700 hover:bg-sky-100 flex items-center gap-1"
                >
                  <Sparkles className="w-3 h-3" /> Load Enquiry Menu
                </button>
              </div>
              <div className="flex items-center gap-1">
                {(['none', 'inline', 'reply'] as const).map(k => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setKeyboardType(k)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold capitalize ${
                      keyboardType === k ? 'bg-sky-600 text-white' : 'bg-white text-slate-600 border border-sky-200'
                    }`}
                  >
                    {k === 'none' ? 'No Buttons' : `${k} Keyboard`}
                  </button>
                ))}
              </div>
            </div>

            {keyboardType !== 'none' && (
              <div className="space-y-2.5">
                {keyboardType === 'reply' && (
                  <label className="flex items-center gap-2 text-[11px] text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={oneTimeReplyKeyboard}
                      onChange={e => setOneTimeReplyKeyboard(e.target.checked)}
                    />
                    <span>Hide reply keyboard after user taps a button (one_time_keyboard)</span>
                  </label>
                )}

                {buttonRows.map((row, rowIdx) => (
                  <div key={rowIdx} className="space-y-1.5 p-2.5 bg-white border border-sky-100 rounded-xl">
                    <div className="flex items-center justify-between text-[10px] font-bold uppercase text-slate-400">
                      <span>Button Row {rowIdx + 1}</span>
                      <button
                        type="button"
                        onClick={() => addButtonToRow(rowIdx)}
                        className="text-sky-600 hover:underline flex items-center gap-0.5"
                      >
                        <Plus className="w-3 h-3" /> Side Button
                      </button>
                    </div>
                    {row.map((btn, btnIdx) => (
                      <div key={btnIdx} className="grid grid-cols-1 sm:grid-cols-12 gap-1.5 items-center">
                        <input
                          type="text"
                          value={btn.text}
                          onChange={e => updateButton(rowIdx, btnIdx, { text: e.target.value })}
                          placeholder="Button Text"
                          className="sm:col-span-4 px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs"
                        />
                        {keyboardType === 'inline' && (
                          <>
                            <select
                              value={btn.actionType}
                              onChange={e => updateButton(rowIdx, btnIdx, { actionType: e.target.value as any })}
                              className="sm:col-span-3 px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-xs"
                            >
                              <option value="url">Open URL</option>
                              <option value="callback">Trigger Action</option>
                            </select>
                            <input
                              type="text"
                              value={btn.value}
                              onChange={e => updateButton(rowIdx, btnIdx, { value: e.target.value })}
                              placeholder={btn.actionType === 'url' ? 'https://...' : 'cmd_help / cmd_human'}
                              className="sm:col-span-4 px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs"
                            />
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => removeButton(rowIdx, btnIdx)}
                          className="sm:col-span-1 p-1.5 text-slate-400 hover:text-rose-600 justify-self-end"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                ))}

                <button
                  type="button"
                  onClick={addButtonRow}
                  className="text-xs font-semibold text-sky-700 hover:underline flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Another Row
                </button>
              </div>
            )}
          </div>

          {deliveryResults.length > 0 && (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-2">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Per-Destination Delivery Report
              </div>
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {deliveryResults.map((r, idx) => (
                  <div
                    key={idx}
                    className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs ${
                      r.status === 'sent'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : 'bg-rose-50 border-rose-200 text-rose-900'
                    }`}
                  >
                    <div className="min-w-0">
                      <span className="font-semibold">{r.label || r.chatId}</span>
                      {r.error && <span className="block text-[11px] text-rose-700">{r.error}</span>}
                    </div>
                    <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-white/80 shrink-0">
                      {r.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={savingDraft || submitting}
              onClick={handleSaveDraft}
              className="w-full py-2.5 px-4 bg-white hover:bg-slate-50 border border-slate-300 text-slate-800 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition shadow-2xs disabled:opacity-50"
            >
              {savingDraft ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4 text-sky-600" />}
              <span>Save Draft</span>
            </button>

            <button
              type="button"
              disabled={submitting || savingDraft}
              onClick={handleSubmit}
              className="w-full py-2.5 px-4 bg-sky-600 hover:bg-sky-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition shadow-xs disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : sendMode === 'schedule' ? (
                <Calendar className="w-4 h-4" />
              ) : sendMode === 'broadcast' ? (
                <Radio className="w-4 h-4" />
              ) : (
                <Send className="w-4 h-4" />
              )}
              <span>
                {sendMode === 'now'
                  ? `Send ${isPollOrQuiz ? (messageType === 'quiz' ? 'Quiz' : 'Poll') : 'Message'} Now`
                  : sendMode === 'schedule'
                    ? 'Queue Scheduled Delivery'
                    : 'Launch Telegram Broadcast'}
              </span>
            </button>
          </div>
        </div>

        {/* Live Visual Telegram Preview */}
        <div className="lg:col-span-5">
          <div className="sticky top-4 bg-gradient-to-br from-sky-100/80 via-slate-100 to-indigo-100/60 border border-sky-200 rounded-2xl p-4 space-y-3">
            <div className="flex items-center justify-between text-[11px] font-bold text-sky-900 uppercase tracking-wider">
              <span>Live Telegram Preview</span>
              <span className="px-2 py-0.5 bg-white/80 rounded-full text-[10px] font-semibold">
                {messageType.toUpperCase()}
              </span>
            </div>

            {mediaUrl && (
              <div className="bg-white rounded-xl p-2.5 border border-slate-200 text-xs text-slate-700 flex items-center gap-2">
                {messageType === 'video' ? <Film className="w-4 h-4 text-sky-600" /> : <ImageIcon className="w-4 h-4 text-sky-600" />}
                <span className="truncate">{mediaUrl}</span>
              </div>
            )}

            {isPollOrQuiz ? (
              <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-xs space-y-3">
                <div>
                  <div className="text-[10px] font-bold uppercase text-sky-600 mb-0.5">
                    {isAnonymous ? 'Anonymous' : 'Public'} {messageType === 'quiz' ? 'Quiz' : allowsMultipleAnswers ? 'Multiple-Choice Poll' : 'Poll'}
                    {openPeriod > 0 ? ` • Closes in ${openPeriod >= 3600 ? `${Math.round(openPeriod / 3600)}h` : `${openPeriod}s`}` : ''}
                  </div>
                  <div className="text-sm font-bold text-slate-900">
                    {pollQuestion.trim() || 'Your poll question appears here...'}
                  </div>
                </div>
                <div className="space-y-1.5">
                  {validOptionsPreview.map((opt, idx) => (
                    <div
                      key={idx}
                      className={`px-3 py-2 rounded-xl border text-xs flex items-center justify-between ${
                        messageType === 'quiz' && correctOptionId === idx
                          ? 'bg-emerald-50 border-emerald-300 text-emerald-900 font-semibold'
                          : 'bg-slate-50 border-slate-200 text-slate-700'
                      }`}
                    >
                      <span>{opt}</span>
                      {messageType === 'quiz' && correctOptionId === idx && (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                      )}
                    </div>
                  ))}
                </div>
                {messageType === 'quiz' && quizExplanation.trim() && (
                  <p className="text-[11px] text-slate-500 italic bg-slate-50 p-2 rounded-lg">
                    Explanation: {quizExplanation}
                  </p>
                )}
              </div>
            ) : (
              <div className="bg-white rounded-2xl rounded-tl-none p-4 border border-slate-200 shadow-xs space-y-2">
                {title.trim() && <div className="text-xs font-bold text-slate-900">{title}</div>}
                <p className="text-xs text-slate-700 whitespace-pre-wrap break-words">
                  {content.trim() || 'Your formatted Telegram message appears here...'}
                </p>
                {linkUrl.trim() && (
                  <div className="text-xs text-sky-600 underline break-all">{linkUrl}</div>
                )}
                {linkUrl.trim() && !disableLinkPreview && (
                  <div className="border-l-2 border-sky-500 pl-2 py-1 bg-sky-50/70 rounded-r text-[11px] text-sky-800">
                    Web Link Preview Enabled
                  </div>
                )}
              </div>
            )}

            {/* Preview Inline or Reply Keyboard */}
            {keyboardType === 'inline' && (
              <div className="space-y-1" data-testid="preview-inline-keyboard">
                {buttonRows.map((row, ri) => (
                  <div key={ri} className="flex gap-1">
                    {row.filter(b => b.text.trim()).map((b, bi) => (
                      <div
                        key={bi}
                        title={b.actionType === 'url' ? `URL: ${b.value || 'https://t.me'}` : `Callback: ${b.value || b.text}`}
                        className="flex-1 py-1.5 px-2 bg-white/95 border border-sky-200 rounded-lg text-center text-xs font-semibold text-sky-700 shadow-2xs"
                      >
                        <span>{b.text}</span>
                        <span className="ml-1 text-[10px] opacity-75">
                          {b.actionType === 'url' ? '↗' : '⚡'}
                        </span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}

            {keyboardType === 'reply' && (
              <div className="bg-slate-200/80 rounded-xl p-2 space-y-1 border border-slate-300" data-testid="preview-reply-keyboard">
                <div className="text-[9px] font-bold uppercase text-slate-500 text-center">
                  Reply Keyboard {oneTimeReplyKeyboard ? '• One-Time' : '• Persistent'}
                </div>
                {buttonRows.map((row, ri) => (
                  <div key={ri} className="flex gap-1">
                    {row.filter(b => b.text.trim()).map((b, bi) => (
                      <div
                        key={bi}
                        className="flex-1 py-1.5 px-2 bg-white rounded-lg text-center text-xs font-medium text-slate-800 shadow-2xs"
                      >
                        {b.text}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
