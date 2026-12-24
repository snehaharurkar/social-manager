import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Calendar,
  Camera,
  Check,
  CheckCircle2,
  ExternalLink,
  Film,
  Globe,
  Hash,
  Image as ImageIcon,
  Link2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Sparkles,
  ThumbsUp,
  Trash2,
  Upload,
  Video,
  X
} from 'lucide-react';
import type {
  Channel,
  MultiPublishResult,
  PlatformPostOverride,
  PostMediaItem,
  ScheduledPost
} from '../types';
import { api, resolveMediaUrl } from '../api';
import { MultiFileUploader } from './MultiFileUploader';

export interface PlatformDraftState {
  title: string;
  content: string;
  hashtags: string;
  link_url: string;
  media_url: string;
  media_items?: PostMediaItem[];
  media_type: 'video' | 'image' | 'text' | 'carousel' | 'media_group';
  media_name: string;
  media_size: number;
  privacy_status: 'public' | 'unlisted' | 'private';
  disableLinkPreview: boolean;
  ctaButtonText: string;
  ctaButtonUrl: string;
}

type DraftFieldKey =
  | 'title'
  | 'content'
  | 'hashtags'
  | 'link_url'
  | 'media'
  | 'privacy_status'
  | 'disableLinkPreview'
  | 'ctaButtonText'
  | 'ctaButtonUrl';

interface ComposerState {
  shared: PlatformDraftState;
  perChannel: Record<string, PlatformDraftState>;
  customizedFields: Record<string, Partial<Record<DraftFieldKey, boolean>>>;
}

interface SingleTabResult {
  postId?: number;
  status: 'idle' | 'publishing' | 'published' | 'scheduled' | 'draft' | 'failed';
  published_url?: string;
  error?: string;
}

interface MultiPlatformComposerModalProps {
  open: boolean;
  onClose: () => void;
  channels: Channel[];
  editingPost?: ScheduledPost | null;
  onRefresh: () => void | Promise<void>;
}

const EMPTY_DRAFT: PlatformDraftState = {
  title: '',
  content: '',
  hashtags: '',
  link_url: '',
  media_url: '',
  media_items: [],
  media_type: 'text',
  media_name: '',
  media_size: 0,
  privacy_status: 'public',
  disableLinkPreview: false,
  ctaButtonText: '',
  ctaButtonUrl: ''
};

function createEmptyComposerState(channels: Channel[]): ComposerState {
  const perChannel: Record<string, PlatformDraftState> = {};
  const customizedFields: Record<string, Partial<Record<DraftFieldKey, boolean>>> = {};
  for (const ch of channels) {
    const cid = String(ch.id);
    perChannel[cid] = { ...EMPTY_DRAFT };
    customizedFields[cid] = {};
  }
  return {
    shared: { ...EMPTY_DRAFT },
    perChannel,
    customizedFields
  };
}

function patchFieldsForKeys(patch: Partial<PlatformDraftState>): DraftFieldKey[] {
  const keys: DraftFieldKey[] = [];
  if ('title' in patch) keys.push('title');
  if ('content' in patch) keys.push('content');
  if ('hashtags' in patch) keys.push('hashtags');
  if ('link_url' in patch) keys.push('link_url');
  if (
    'media_url' in patch ||
    'media_items' in patch ||
    'media_type' in patch ||
    'media_name' in patch ||
    'media_size' in patch
  ) {
    keys.push('media');
  }
  if ('privacy_status' in patch) keys.push('privacy_status');
  if ('disableLinkPreview' in patch) keys.push('disableLinkPreview');
  if ('ctaButtonText' in patch) keys.push('ctaButtonText');
  if ('ctaButtonUrl' in patch) keys.push('ctaButtonUrl');
  return keys;
}

function applySharedPatchToChannel(
  channelDraft: PlatformDraftState,
  customFlags: Partial<Record<DraftFieldKey, boolean>> | undefined,
  patch: Partial<PlatformDraftState>
): PlatformDraftState {
  const flags = customFlags || {};
  const next: PlatformDraftState = { ...channelDraft };
  if ('title' in patch && !flags.title) next.title = patch.title ?? next.title;
  if ('content' in patch && !flags.content) next.content = patch.content ?? next.content;
  if ('hashtags' in patch && !flags.hashtags) next.hashtags = patch.hashtags ?? next.hashtags;
  if ('link_url' in patch && !flags.link_url) next.link_url = patch.link_url ?? next.link_url;
  if (!flags.media) {
    if ('media_url' in patch) next.media_url = patch.media_url ?? '';
    if ('media_items' in patch) next.media_items = patch.media_items ?? [];
    if ('media_type' in patch) next.media_type = patch.media_type ?? 'text';
    if ('media_name' in patch) next.media_name = patch.media_name ?? '';
    if ('media_size' in patch) next.media_size = patch.media_size ?? 0;
  }
  if ('privacy_status' in patch && !flags.privacy_status) {
    next.privacy_status = patch.privacy_status ?? next.privacy_status;
  }
  if ('disableLinkPreview' in patch && !flags.disableLinkPreview) {
    next.disableLinkPreview = patch.disableLinkPreview ?? next.disableLinkPreview;
  }
  if ('ctaButtonText' in patch && !flags.ctaButtonText) {
    next.ctaButtonText = patch.ctaButtonText ?? next.ctaButtonText;
  }
  if ('ctaButtonUrl' in patch && !flags.ctaButtonUrl) {
    next.ctaButtonUrl = patch.ctaButtonUrl ?? next.ctaButtonUrl;
  }
  return next;
}

function inferMediaType(url: string, fallbackType?: string): 'video' | 'image' | 'text' {
  const clean = url.trim();
  if (!clean) return 'text';
  if (fallbackType === 'video' || /\.(mp4|mov|avi|mkv|webm|m4v)(\?.*)?$/i.test(clean)) {
    return 'video';
  }
  if (fallbackType === 'image' || /\.(jpg|jpeg|png|webp|gif|bmp|svg)(\?.*)?$/i.test(clean)) {
    return 'image';
  }
  return fallbackType === 'video' ? 'video' : 'image';
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function countHashtags(raw: string, content: string): number {
  const fromField = raw
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(t => (t.startsWith('#') ? t.toLowerCase() : `#${t.toLowerCase()}`));
  const fromContent = (content.match(/#[\w]+/g) || []).map(t => t.toLowerCase());
  return new Set([...fromField, ...fromContent]).size;
}

function buildFinalPreviewText(draft: PlatformDraftState): string {
  let out = draft.content.trim();
  const link = draft.link_url.trim();
  if (link && !out.includes(link)) {
    out = out ? `${out}\n\n${link}` : link;
  }
  const tags = draft.hashtags
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(t => (t.startsWith('#') ? t : `#${t.replace(/^#+/, '')}`));
  const missingTags = tags.filter(t => !out.toLowerCase().includes(t.toLowerCase()));
  if (missingTags.length > 0) {
    out = out ? `${out}\n\n${missingTags.join(' ')}` : missingTags.join(' ');
  }
  return out.trim();
}

function toPayloadOverride(draft: PlatformDraftState, platform: string): PlatformPostOverride {
  const platformMeta: Record<string, any> = {};
  if (draft.media_name) platformMeta.mediaName = draft.media_name;
  if (draft.media_size) platformMeta.mediaSize = draft.media_size;

  if (platform === 'telegram') {
    platformMeta.disableLinkPreview = draft.disableLinkPreview;
    if (draft.ctaButtonText.trim() && draft.ctaButtonUrl.trim()) {
      platformMeta.replyMarkup = {
        inline_keyboard: [[{ text: draft.ctaButtonText.trim(), url: draft.ctaButtonUrl.trim() }]]
      };
    }
  }

  const cleanItems: PostMediaItem[] = Array.isArray(draft.media_items) && draft.media_items.length > 0
    ? draft.media_items
    : draft.media_url.trim()
      ? [{ url: draft.media_url.trim(), media_type: inferMediaType(draft.media_url, draft.media_type) === 'video' ? 'video' : 'image', name: draft.media_name || undefined, size: draft.media_size || undefined }]
      : [];
  const cleanUrl = cleanItems[0]?.url || draft.media_url.trim();
  const cleanMediaType = cleanItems.length > 1
    ? (platform === 'instagram' ? 'carousel' : platform === 'telegram' ? 'media_group' : cleanItems[0].media_type)
    : (cleanUrl
        ? draft.media_type === 'text' || draft.media_type === 'carousel' || draft.media_type === 'media_group'
          ? inferMediaType(cleanUrl, platform === 'youtube' ? 'video' : 'image')
          : draft.media_type
        : 'text');

  return {
    title: draft.title.trim() || undefined,
    content: draft.content.trim(),
    hashtags: draft.hashtags.trim() || undefined,
    link_url: draft.link_url.trim() || undefined,
    media_url: cleanUrl || undefined,
    media_items: cleanItems.length > 0 ? cleanItems : undefined,
    media_type: cleanMediaType as PlatformPostOverride['media_type'],
    privacy_status: draft.privacy_status,
    platform_meta: Object.keys(platformMeta).length > 0 ? platformMeta : undefined
  };
}

function validateChannelDraft(ch: Channel, draft: PlatformDraftState): { valid: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fullText = buildFinalPreviewText(draft);
  const mediaItems: PostMediaItem[] = Array.isArray(draft.media_items) && draft.media_items.length > 0
    ? draft.media_items
    : draft.media_url.trim()
      ? [{ url: draft.media_url.trim(), media_type: inferMediaType(draft.media_url, draft.media_type) === 'video' ? 'video' : 'image' }]
      : [];

  if (!draft.content.trim() && !draft.title.trim() && !draft.media_url.trim() && mediaItems.length === 0) {
    errors.push('Enter a caption, title, or attach media.');
    return { valid: false, errors, warnings };
  }

  if (ch.platform === 'youtube') {
    if (mediaItems.length > 1) {
      errors.push(`YouTube supports only 1 video file per post (${mediaItems.length} files attached). Customize this channel tab to keep only 1 video.`);
    }
    if (!draft.media_url.trim() || (mediaItems[0]?.media_type !== 'video' && draft.media_type !== 'video')) {
      errors.push('YouTube requires an uploaded video file (.mp4, .mov, .webm).');
    }
    if (!draft.title.trim()) {
      errors.push('YouTube requires a video title (max 100 chars).');
    } else if (draft.title.trim().length > 100) {
      errors.push(`Video title exceeds 100 characters (${draft.title.trim().length}/100).`);
    }
    if (fullText.length > 5000) {
      errors.push(`Description exceeds 5,000 characters (${fullText.length}/5000).`);
    }
  } else if (ch.platform === 'instagram') {
    let chMeta: any = {};
    try {
      chMeta = typeof (ch as any).metadata === 'string' ? JSON.parse((ch as any).metadata || '{}') : ((ch as any).metadata || {});
    } catch {}
    if (!draft.media_url.trim() && mediaItems.length === 0) {
      errors.push('Instagram requires an image or video attachment.');
    }
    if (chMeta?.provider === 'uplika' && mediaItems.length > 1) {
      errors.push('Instagram via Uplika supports 1 media file per post (Carousels require a direct Instagram Business connection).');
    }
    if (mediaItems.length > 10) {
      errors.push(`Instagram Carousels support at most 10 items (${mediaItems.length}/10).`);
    }
    if (fullText.length > 2200) {
      errors.push(`Caption exceeds Instagram's 2,200 character limit (${fullText.length}/2200).`);
    }
    const tagCount = countHashtags(draft.hashtags, draft.content);
    if (tagCount > 30) {
      errors.push(`Instagram allows max 30 hashtags (${tagCount}/30).`);
    }
  } else if (ch.platform === 'facebook') {
    const videoCount = mediaItems.filter(m => m.media_type === 'video').length;
    const photoCount = mediaItems.length - videoCount;
    if (!fullText.trim() && mediaItems.length === 0) {
      errors.push('Facebook needs text, a link, photos or a video (a title alone is not posted).');
    }
    if (fullText.length > 63206) {
      errors.push(`Facebook text exceeds 63,206 characters (${fullText.length}/63206).`);
    }
    if (videoCount > 0 && photoCount > 0) {
      errors.push('Facebook cannot mix photos and a video in one post. Customize this tab to keep one kind.');
    }
    if (videoCount > 1) {
      errors.push(`Facebook supports only 1 video per post (${videoCount} attached).`);
    }
    if (photoCount > 10) {
      errors.push(`Facebook supports at most 10 photos per post (${photoCount}/10).`);
    }
    for (const item of mediaItems) {
      const ext = /\.([a-z0-9]+)$/i.exec(item.name || item.url.split(/[?#]/)[0])?.[1]?.toLowerCase();
      const allowed = item.media_type === 'video' ? ['mp4', 'mov'] : ['jpg', 'jpeg', 'png', 'webp'];
      if (ext && !allowed.includes(ext)) {
        errors.push(`Facebook accepts only ${allowed.join(', ').toUpperCase()} for a ${item.media_type === 'video' ? 'video' : 'photo'} (.${ext} attached).`);
        break;
      }
    }
  } else if (ch.platform === 'telegram') {
    const hasMedia = mediaItems.length > 0 || Boolean(draft.media_url.trim());
    const limit = hasMedia ? 1024 : 4096;
    const totalLen = (draft.title.trim() ? draft.title.trim().length + 2 : 0) + fullText.length;
    if (totalLen > limit) {
      errors.push(`Telegram ${hasMedia ? 'media caption' : 'text message'} exceeds ${limit} characters (${totalLen}/${limit}).`);
    }
    if (mediaItems.length > 1 && draft.ctaButtonText.trim() && draft.ctaButtonUrl.trim()) {
      warnings.push('Telegram sendMediaGroup cannot include inline buttons directly; button will be sent in a companion follow-up message.');
    } else if (draft.ctaButtonText.trim() && !draft.ctaButtonUrl.trim()) {
      warnings.push('Add a valid https:// URL for the Telegram inline button.');
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

function getPlatformIcon(platform: string, className = 'w-4 h-4') {
  if (platform === 'youtube') return <Video className={`${className} text-red-600`} />;
  if (platform === 'instagram') return <Camera className={`${className} text-pink-600`} />;
  if (platform === 'facebook') return <ThumbsUp className={`${className} text-blue-600`} />;
  return <Send className={`${className} text-sky-600`} />;
}

export const MultiPlatformComposerModal: React.FC<MultiPlatformComposerModalProps> = ({
  open,
  onClose,
  channels,
  editingPost,
  onRefresh
}) => {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [activeTab, setActiveTab] = useState<string>('shared');
  const [composer, setComposer] = useState<ComposerState>(() => createEmptyComposerState(channels));
  const [scheduledAt, setScheduledAt] = useState<string>('');
  const [uploadingFor, setUploadingFor] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [mediaLoadErrorUrl, setMediaLoadErrorUrl] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [tabResults, setTabResults] = useState<Record<string, SingleTabResult>>({});
  const [batchResult, setBatchResult] = useState<MultiPublishResult | null>(null);
  const [retryingBatch, setRetryingBatch] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const sessionInitializedRef = useRef<string | null>(null);
  const channelsRef = useRef(channels);
  channelsRef.current = channels;

  // Initialize ONLY once per open session or when switching editingPost.id.
  // Never reset drafts or uploaded media when parent channels array refreshes in the background!
  useEffect(() => {
    if (!open) {
      sessionInitializedRef.current = null;
      return;
    }

    const sessionKey = editingPost ? `edit_${editingPost.id}` : 'create_new';
    if (sessionInitializedRef.current === sessionKey) {
      return;
    }
    sessionInitializedRef.current = sessionKey;

    setErrorBanner(null);
    setUploadError(null);
    setMediaLoadErrorUrl(null);
    setBatchResult(null);
    setTabResults({});

    if (editingPost) {
      const chId = String(editingPost.channel_id);
      let metaObj: any = {};
      try {
        metaObj = JSON.parse(editingPost.platform_meta_json || '{}');
      } catch {}
      const firstBtn = metaObj?.replyMarkup?.inline_keyboard?.[0]?.[0];
      const existingUrl = editingPost.media_url || '';
      let parsedMediaItems: PostMediaItem[] = [];
      try {
        const rawItems = typeof editingPost.media_items_json === 'string'
          ? JSON.parse(editingPost.media_items_json || '[]')
          : (editingPost.media_items || editingPost.media_items_json || []);
        if (Array.isArray(rawItems)) parsedMediaItems = rawItems;
      } catch {}
      if (parsedMediaItems.length === 0 && existingUrl) {
        parsedMediaItems = [{
          url: existingUrl,
          media_type: inferMediaType(existingUrl, editingPost.media_type) === 'video' ? 'video' : 'image',
          name: metaObj?.mediaName || existingUrl.split('/').pop() || 'Attached Media',
          size: Number(metaObj?.mediaSize) || 0
        }];
      }

      const initial: PlatformDraftState = {
        title: editingPost.title || '',
        content: editingPost.content || '',
        hashtags: editingPost.hashtags || '',
        link_url: editingPost.link_url || '',
        media_url: parsedMediaItems[0]?.url || existingUrl,
        media_items: parsedMediaItems,
        media_type: existingUrl
          ? (editingPost.media_type === 'carousel' || editingPost.media_type === 'media_group'
              ? editingPost.media_type
              : inferMediaType(existingUrl, editingPost.media_type))
          : 'text',
        media_name: metaObj?.mediaName || (existingUrl ? existingUrl.split('/').pop() || 'Attached Media' : ''),
        media_size: Number(metaObj?.mediaSize) || 0,
        privacy_status: (editingPost.privacy_status as any) || 'public',
        disableLinkPreview: Boolean(metaObj?.disableLinkPreview),
        ctaButtonText: firstBtn?.text || '',
        ctaButtonUrl: firstBtn?.url || ''
      };

      setSelectedIds([chId]);
      setComposer({
        shared: { ...initial },
        perChannel: { [chId]: { ...initial } },
        customizedFields: {
          [chId]: { title: true, content: true, hashtags: true, link_url: true, media: true }
        }
      });
      setActiveTab(chId);

      if (editingPost.scheduled_at) {
        const rawSched = editingPost.scheduled_at;
        const dt = new Date(rawSched.includes('T') ? rawSched : rawSched.replace(' ', 'T') + 'Z');
        if (!Number.isNaN(dt.getTime())) {
          const localIso = new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
          setScheduledAt(localIso);
        }
      }
      return;
    }

    const currentChannels = channelsRef.current;
    const defaultIds = currentChannels.map(c => String(c.id));
    setSelectedIds(defaultIds);
    setComposer(createEmptyComposerState(currentChannels));
    setActiveTab(defaultIds.length > 1 ? 'shared' : defaultIds[0] || 'shared');

    const nextHour = new Date(Date.now() + 3600000);
    setScheduledAt(new Date(nextHour.getTime() - nextHour.getTimezoneOffset() * 60000).toISOString().slice(0, 16));
  }, [open, editingPost]);

  // If new channels load asynchronously while modal is open, merge only missing entries without clobbering user edits
  useEffect(() => {
    if (!open || editingPost || channels.length === 0) return;
    setComposer(prev => {
      let changed = false;
      const nextPerChannel = { ...prev.perChannel };
      const nextCustom = { ...prev.customizedFields };
      for (const ch of channels) {
        const cid = String(ch.id);
        if (!nextPerChannel[cid]) {
          nextPerChannel[cid] = { ...prev.shared };
          nextCustom[cid] = {};
          changed = true;
        }
      }
      if (!changed) return prev;
      return { ...prev, perChannel: nextPerChannel, customizedFields: nextCustom };
    });
  }, [open, editingPost, channels]);

  const selectedChannels = useMemo(
    () => channels.filter(c => selectedIds.includes(String(c.id))),
    [channels, selectedIds]
  );

  if (!open) return null;

  const getDraftForTab = (tabId: string): PlatformDraftState => {
    if (tabId === 'shared') return composer.shared;
    return composer.perChannel[tabId] || composer.shared;
  };

  // Atomic pure functional state update — zero stale closures, field-level customization isolation
  const updateCurrentDraft = (tabId: string, patch: Partial<PlatformDraftState>) => {
    setErrorBanner(null);
    if ('media_url' in patch) {
      setUploadError(null);
      setMediaLoadErrorUrl(null);
    }

    setComposer(prev => {
      if (tabId === 'shared') {
        const nextShared = { ...prev.shared, ...patch };
        const nextPerChannel = { ...prev.perChannel };
        for (const ch of channelsRef.current) {
          const cid = String(ch.id);
          const existing = nextPerChannel[cid] || prev.shared;
          nextPerChannel[cid] = applySharedPatchToChannel(existing, prev.customizedFields[cid], patch);
        }
        return {
          ...prev,
          shared: nextShared,
          perChannel: nextPerChannel
        };
      }

      const prevChannelDraft = prev.perChannel[tabId] || prev.shared;
      const markedKeys = patchFieldsForKeys(patch);
      const nextFlags = { ...(prev.customizedFields[tabId] || {}) };
      for (const k of markedKeys) {
        nextFlags[k] = true;
      }

      return {
        ...prev,
        perChannel: {
          ...prev.perChannel,
          [tabId]: { ...prevChannelDraft, ...patch }
        },
        customizedFields: {
          ...prev.customizedFields,
          [tabId]: nextFlags
        }
      };
    });
  };

  const resetTabToShared = (channelId: string) => {
    setComposer(prev => ({
      ...prev,
      perChannel: {
        ...prev.perChannel,
        [channelId]: { ...prev.shared }
      },
      customizedFields: {
        ...prev.customizedFields,
        [channelId]: {}
      }
    }));
  };

  const resetMediaToShared = (channelId: string) => {
    setComposer(prev => {
      const current = prev.perChannel[channelId] || prev.shared;
      return {
        ...prev,
        perChannel: {
          ...prev.perChannel,
          [channelId]: {
            ...current,
            media_url: prev.shared.media_url,
            media_items: prev.shared.media_items || [],
            media_type: prev.shared.media_type,
            media_name: prev.shared.media_name,
            media_size: prev.shared.media_size
          }
        },
        customizedFields: {
          ...prev.customizedFields,
          [channelId]: {
            ...(prev.customizedFields[channelId] || {}),
            media: false
          }
        }
      };
    });
  };

  const toggleChannelSelection = (chId: string) => {
    if (editingPost) return;
    const exists = selectedIds.includes(chId);
    const nextIds = exists ? selectedIds.filter(id => id !== chId) : [...selectedIds, chId];

    setSelectedIds(nextIds);
    if (!exists) {
      setComposer(prev => {
        if (prev.perChannel[chId]) return prev;
        return {
          ...prev,
          perChannel: { ...prev.perChannel, [chId]: { ...prev.shared } },
          customizedFields: { ...prev.customizedFields, [chId]: {} }
        };
      });
      if (nextIds.length === 1) setActiveTab(chId);
    } else if (activeTab === chId) {
      setActiveTab(nextIds.length > 0 ? nextIds[0] : 'shared');
    }
  };

  const handleUploadMedia = async (targetTabId: string, file: File) => {
    setUploadingFor(targetTabId);
    setUploadError(null);
    setErrorBanner(null);
    try {
      const uploaded = await api.uploadMedia(file);
      const cleanType = uploaded.mediaType === 'video' ? 'video' : 'image';
      updateCurrentDraft(targetTabId, {
        media_url: uploaded.url,
        media_type: cleanType,
        media_name: uploaded.originalName || file.name,
        media_size: uploaded.size || file.size
      });
    } catch (err: any) {
      const msg = err.message || 'Media upload failed';
      // Do NOT clear existing attached media on upload failure
      setUploadError(msg);
      setErrorBanner(`Media upload failed: ${msg}`);
    } finally {
      setUploadingFor(null);
    }
  };

  const handleSaveEditedPost = async (mode: 'save' | 'publish_now') => {
    if (!editingPost) return;
    const chId = String(editingPost.channel_id);
    const ch = channels.find(c => String(c.id) === chId) || ({
      id: chId,
      platform: editingPost.platform,
      display_name: editingPost.channel_name || editingPost.platform
    } as Channel);
    const draft = getDraftForTab(chId);

    if (mode === 'publish_now' || editingPost.status !== 'draft') {
      const check = validateChannelDraft(ch, draft);
      if (!check.valid) {
        setErrorBanner(check.errors[0]);
        return;
      }
    }

    setSubmitting(true);
    setErrorBanner(null);
    try {
      const override = toPayloadOverride(draft, ch.platform);
      await api.updatePost(editingPost.id, {
        title: override.title,
        content: override.content || '',
        hashtags: override.hashtags,
        link_url: override.link_url,
        media_url: override.media_url,
        media_items: override.media_items || [],
        media_type: override.media_type,
        privacy_status: override.privacy_status,
        platform_meta: override.platform_meta,
        scheduled_at: scheduledAt ? new Date(scheduledAt).toISOString() : editingPost.scheduled_at,
        is_draft: editingPost.is_draft ? 1 : 0
      });

      if (mode === 'publish_now') {
        await api.publishPostNow(editingPost.id);
      }
      await onRefresh();
      onClose();
    } catch (err: any) {
      setErrorBanner(err.message || 'Failed to update post');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePublishSingleChannel = async (ch: Channel) => {
    const cid = String(ch.id);
    const draft = getDraftForTab(cid);
    const check = validateChannelDraft(ch, draft);
    if (!check.valid) {
      setTabResults(prev => ({
        ...prev,
        [cid]: { status: 'failed', error: check.errors.join(' ') }
      }));
      return;
    }

    setTabResults(prev => ({ ...prev, [cid]: { status: 'publishing' } }));
    setErrorBanner(null);
    try {
      const override = toPayloadOverride(draft, ch.platform);
      const res = await api.multiPublishPosts({
        channel_ids: [ch.id],
        title: override.title,
        content: override.content,
        media_url: override.media_url,
        media_items: override.media_items,
        media_type: override.media_type,
        platform_overrides: { [cid]: override },
        action: 'publish_now'
      });

      const item = res.results?.[0];
      if (item?.status === 'published') {
        setTabResults(prev => ({
          ...prev,
          [cid]: {
            postId: item.id,
            status: 'published',
            published_url: item.published_url
          }
        }));
      } else {
        setTabResults(prev => ({
          ...prev,
          [cid]: {
            postId: item?.id,
            status: 'failed',
            error: item?.error || 'Publish failed'
          }
        }));
      }
      await onRefresh();
    } catch (err: any) {
      setTabResults(prev => ({
        ...prev,
        [cid]: { status: 'failed', error: err.message || 'Publish failed' }
      }));
    }
  };

  const handleSubmitAll = async (action: 'publish_now' | 'schedule' | 'draft') => {
    setErrorBanner(null);
    if (selectedChannels.length === 0) {
      setErrorBanner('Select at least one connected platform.');
      return;
    }

    if (action !== 'draft') {
      const invalidMessages: string[] = [];
      for (const ch of selectedChannels) {
        const check = validateChannelDraft(ch, getDraftForTab(String(ch.id)));
        if (!check.valid) {
          invalidMessages.push(`${ch.display_name}: ${check.errors[0]}`);
        }
      }
      if (invalidMessages.length > 0) {
        setErrorBanner(invalidMessages.join(' | '));
        return;
      }
      if (action === 'schedule' && !scheduledAt) {
        setErrorBanner('Choose a date and time to schedule posts.');
        return;
      }
    }

    const overrides: Record<string, PlatformPostOverride> = {};
    for (const ch of selectedChannels) {
      const cid = String(ch.id);
      overrides[cid] = toPayloadOverride(getDraftForTab(cid), ch.platform);
    }

    setSubmitting(true);
    try {
      const result = await api.multiPublishPosts({
        channel_ids: selectedChannels.map(c => c.id),
        title: composer.shared.title.trim() || undefined,
        content: composer.shared.content.trim(),
        hashtags: composer.shared.hashtags.trim() || undefined,
        link_url: composer.shared.link_url.trim() || undefined,
        media_url: composer.shared.media_url.trim() || undefined,
        media_items: composer.shared.media_items?.length ? composer.shared.media_items : undefined,
        media_type: composer.shared.media_url.trim() ? composer.shared.media_type : 'text',
        privacy_status: composer.shared.privacy_status,
        scheduled_at: action === 'schedule' && scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
        platform_overrides: overrides,
        action: action === 'publish_now' ? 'publish_now' : 'schedule',
        is_draft: action === 'draft'
      });

      await onRefresh();

      if (action === 'publish_now') {
        setBatchResult(result);
        const nextTabResults: Record<string, SingleTabResult> = {};
        (result.results || []).forEach(r => {
          nextTabResults[String(r.channel_id)] = {
            postId: r.id,
            status: r.status === 'published' ? 'published' : 'failed',
            published_url: r.published_url,
            error: r.error
          };
        });
        setTabResults(nextTabResults);
      } else {
        onClose();
      }
    } catch (err: any) {
      setErrorBanner(err.message || 'Multi-platform operation failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryFailedBatch = async () => {
    if (!batchResult?.batchId) return;
    setRetryingBatch(true);
    try {
      const retried = await api.retryFailedBatch(batchResult.batchId);
      await onRefresh();
      if (Array.isArray(retried.results)) {
        setBatchResult(prev => {
          if (!prev) return prev;
          const updatedMap = new Map<number, any>(retried.results.map((r: any) => [r.id, r]));
          const merged = (prev.results || []).map(item => updatedMap.get(item.id) || item);
          const successful = merged.filter(r => r.status === 'published').length;
          return {
            ...prev,
            summary: { total: merged.length, successful, failed: merged.length - successful },
            results: merged
          };
        });
      }
    } catch (err: any) {
      setErrorBanner(err.message || 'Retry failed');
    } finally {
      setRetryingBatch(false);
    }
  };

  const activeChannel = selectedChannels.find(c => String(c.id) === activeTab) || null;
  const activePlatform = activeChannel?.platform || 'shared';
  const currentDraft = getDraftForTab(activeTab);
  const currentCustomFlags = activeTab === 'shared' ? {} : composer.customizedFields[activeTab] || {};
  const isTabCustomized = Object.values(currentCustomFlags).some(Boolean);
  const currentValidation = activeChannel
    ? validateChannelDraft(activeChannel, currentDraft)
    : { valid: true, errors: [], warnings: [] };
  const previewFullText = buildFinalPreviewText(currentDraft);
  const activeResult = activeChannel ? tabResults[String(activeChannel.id)] : undefined;
  const resolvedPreviewSrc = resolveMediaUrl(currentDraft.media_url);
  const hasMediaLoadErr = Boolean(resolvedPreviewSrc && mediaLoadErrorUrl === resolvedPreviewSrc);

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto">
      <div className="bg-white w-full max-w-5xl rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-6 py-4 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-indigo-600" />
              {editingPost ? 'Edit Platform Post' : 'Platform-Specific Multi-Platform Composer'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Compose once in Shared Base or switch tabs to tailor captions, titles, hashtags, links, and media independently per platform.
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 rounded-lg transition"
            aria-label="Close Composer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5">
          {errorBanner && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span className="font-medium">{errorBanner}</span>
            </div>
          )}

          {/* Multi-Platform Publish Summary Banner */}
          {batchResult && (
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className={`w-4 h-4 ${batchResult.summary?.failed ? 'text-amber-600' : 'text-emerald-600'}`} />
                  <span className="text-xs font-bold text-slate-900">
                    Published {batchResult.summary?.successful || 0} of {batchResult.summary?.total || 0} selected platforms
                  </span>
                </div>
                {(batchResult.summary?.failed || 0) > 0 && (
                  <button
                    onClick={handleRetryFailedBatch}
                    disabled={retryingBatch}
                    className="px-3 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-[11px] font-semibold flex items-center gap-1.5 disabled:opacity-50"
                  >
                    {retryingBatch ? <Loader2 className="w-3 h-3 animate-spin" /> : <RotateCcw className="w-3 h-3" />}
                    Retry Failed Platforms
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {(batchResult.results || []).map(item => (
                  <div
                    key={item.id}
                    className={`p-2.5 rounded-lg border text-xs ${
                      item.status === 'published'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : 'bg-rose-50 border-rose-200 text-rose-900'
                    }`}
                  >
                    <div className="flex items-center justify-between font-bold">
                      <span className="flex items-center gap-1.5 truncate">
                        {getPlatformIcon(item.platform, 'w-3.5 h-3.5')}
                        {item.channel_name}
                      </span>
                      <span className="uppercase text-[10px]">{item.status}</span>
                    </div>
                    {item.published_url && (
                      <a
                        href={item.published_url}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold underline"
                      >
                        View Live <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                    {item.error && <p className="mt-1 text-[11px] text-rose-700 break-words">{item.error}</p>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Step 1: Multi-Account & Destination Selector Grouped by Platform */}
          {!editingPost && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                  1. Select Target Accounts & Destinations ({selectedChannels.length} of {channels.length} selected)
                </label>
                {channels.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedIds.length === channels.length) {
                        setSelectedIds([]);
                      } else {
                        setSelectedIds(channels.map(c => String(c.id)));
                      }
                    }}
                    className="text-[11px] font-semibold text-indigo-600 hover:text-indigo-800"
                  >
                    {selectedIds.length === channels.length ? 'Deselect All' : 'Select All Accounts'}
                  </button>
                )}
              </div>

              {channels.length === 0 ? (
                <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-800">
                  No connected accounts or destinations found. Connect YouTube, Instagram, Facebook, or Telegram in Connected Accounts first.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {(['instagram', 'facebook', 'youtube', 'telegram'] as const).map(plat => {
                    const group = channels.filter(c => c.platform === plat);
                    if (group.length === 0) return null;
                    const groupSelectedCount = group.filter(c => selectedIds.includes(String(c.id))).length;
                    const allGroupSelected = groupSelectedCount === group.length;
                    const platLabel = plat === 'youtube' ? 'YouTube Channels' : plat === 'instagram' ? 'Instagram Accounts' : plat === 'facebook' ? 'Facebook Pages' : 'Telegram Destinations';

                    return (
                      <div key={plat} className="p-3 bg-slate-50/90 border border-slate-200 rounded-xl space-y-2">
                        <div className="flex items-center justify-between border-b border-slate-200/70 pb-1.5">
                          <span className="text-[11px] font-bold text-slate-800 flex items-center gap-1.5">
                            {getPlatformIcon(plat, 'w-3.5 h-3.5')}
                            {platLabel} ({groupSelectedCount}/{group.length})
                          </span>
                          {group.length > 1 && (
                            <button
                              type="button"
                              onClick={() => {
                                const groupIds = group.map(g => String(g.id));
                                setSelectedIds(prev => {
                                  const without = prev.filter(id => !groupIds.includes(id));
                                  return allGroupSelected ? without : [...without, ...groupIds];
                                });
                              }}
                              className="text-[10px] font-semibold text-indigo-600 hover:underline"
                            >
                              {allGroupSelected ? 'None' : 'All'}
                            </button>
                          )}
                        </div>
                        <div className="space-y-1.5 max-h-36 overflow-y-auto pr-0.5">
                          {group.map(ch => {
                            const cid = String(ch.id);
                            const isSelected = selectedIds.includes(cid);
                            return (
                              <button
                                key={cid}
                                type="button"
                                onClick={() => toggleChannelSelection(cid)}
                                className={`w-full text-left px-2.5 py-1.5 rounded-lg border text-xs flex items-center justify-between gap-2 transition ${
                                  isSelected
                                    ? 'bg-indigo-50 border-indigo-400 text-indigo-950 shadow-2xs'
                                    : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                                }`}
                              >
                                <div className="min-w-0 flex items-center gap-2">
                                  {ch.avatar_url ? (
                                    <img
                                      src={ch.avatar_url}
                                      alt={ch.display_name}
                                      className="w-5 h-5 rounded-md object-cover shrink-0 border border-slate-200"
                                    />
                                  ) : (
                                    getPlatformIcon(ch.platform, 'w-3.5 h-3.5 shrink-0')
                                  )}
                                  <div className="min-w-0">
                                    <div className="font-semibold truncate text-[11px]">{ch.display_name}</div>
                                    <div className="text-[10px] text-slate-400 truncate font-mono">
                                      {ch.username || ch.platform_id}
                                    </div>
                                  </div>
                                </div>
                                {isSelected && <Check className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Step 2: Platform Tabs */}
          {selectedChannels.length > 0 && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 pb-2">
                {!editingPost && selectedChannels.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setActiveTab('shared')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition ${
                      activeTab === 'shared'
                        ? 'bg-indigo-600 text-white shadow-xs'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    <Globe className="w-3.5 h-3.5" />
                    <span>Shared Base</span>
                    {composer.shared.media_url && (
                      <span className="w-2 h-2 rounded-full bg-emerald-400" title="Shared media attached" />
                    )}
                  </button>
                )}

                {selectedChannels.map(ch => {
                  const cid = String(ch.id);
                  const isActive = activeTab === cid;
                  const tabDraft = getDraftForTab(cid);
                  const validation = validateChannelDraft(ch, tabDraft);
                  const resState = tabResults[cid];
                  const tabCustom = Object.values(composer.customizedFields[cid] || {}).some(Boolean);
                  return (
                    <button
                      key={cid}
                      type="button"
                      onClick={() => setActiveTab(cid)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition border ${
                        isActive
                          ? 'bg-slate-900 text-white border-slate-900 shadow-xs'
                          : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {getPlatformIcon(ch.platform, 'w-3.5 h-3.5')}
                      <span>{ch.display_name}</span>
                      {tabDraft.media_url && (
                        <span className="text-[9px] px-1 py-0.2 bg-emerald-500/20 text-emerald-400 rounded font-bold">
                          Media
                        </span>
                      )}
                      {tabCustom && !editingPost && (
                        <span className="text-[9px] px-1.5 py-0.2 bg-indigo-500/20 text-indigo-300 rounded font-bold">
                          Edited
                        </span>
                      )}
                      {resState?.status === 'published' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />}
                      {resState?.status === 'failed' && <AlertCircle className="w-3.5 h-3.5 text-rose-400" />}
                      {!resState && !validation.valid && (
                        <span className="w-2 h-2 rounded-full bg-amber-400" title={validation.errors[0]} />
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Editor + Live Preview Split */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                {/* Left: Platform-Specific Fields */}
                <div className="lg:col-span-7 space-y-4">
                  {/* Tab Context Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5">
                    <div className="flex items-center gap-2 text-xs">
                      {activeTab === 'shared' ? (
                        <>
                          <Globe className="w-4 h-4 text-indigo-600" />
                          <span className="font-bold text-slate-800">Shared Base Content</span>
                          <span className="text-slate-500">— auto-fills unedited fields & media across platforms</span>
                        </>
                      ) : (
                        <>
                          {getPlatformIcon(activePlatform, 'w-4 h-4')}
                          <span className="font-bold text-slate-800">
                            {activeChannel?.display_name} ({activePlatform.toUpperCase()})
                          </span>
                          {!editingPost && isTabCustomized && (
                            <button
                              type="button"
                              onClick={() => resetTabToShared(activeTab)}
                              className="text-[11px] text-indigo-600 hover:underline flex items-center gap-1 ml-2"
                            >
                              <RotateCcw className="w-3 h-3" /> Reset All to Shared
                            </button>
                          )}
                        </>
                      )}
                    </div>

                    {!editingPost && activeChannel && (
                      <button
                        type="button"
                        onClick={() => handlePublishSingleChannel(activeChannel)}
                        disabled={activeResult?.status === 'publishing'}
                        className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-[11px] font-semibold flex items-center gap-1 disabled:opacity-50"
                      >
                        {activeResult?.status === 'publishing' ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Send className="w-3 h-3" />
                        )}
                        Publish to {activePlatform} Only
                      </button>
                    )}
                  </div>

                  {/* Per-tab status / errors */}
                  {activeResult?.status === 'published' && (
                    <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800 flex items-center justify-between">
                      <span className="font-semibold">Published to {activeChannel?.display_name}!</span>
                      {activeResult.published_url && (
                        <a href={activeResult.published_url} target="_blank" rel="noreferrer" className="underline font-bold flex items-center gap-1">
                          Open Post <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  )}

                  {activeResult?.status === 'failed' && (
                    <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-center justify-between gap-2">
                      <span>{activeResult.error}</span>
                      {activeChannel && (
                        <button
                          type="button"
                          onClick={() => handlePublishSingleChannel(activeChannel)}
                          className="px-2 py-1 bg-rose-600 text-white rounded-md font-semibold text-[11px] shrink-0"
                        >
                          Retry
                        </button>
                      )}
                    </div>
                  )}

                  {!currentValidation.valid && (
                    <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 space-y-0.5">
                      {currentValidation.errors.map((e, i) => (
                        <div key={i} className="flex items-center gap-1.5">
                          <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                          <span>{e}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Title (every platform but Instagram; on Facebook it is only the video title) */}
                  {(activePlatform === 'shared' || activePlatform === 'youtube' || activePlatform === 'telegram' || activePlatform === 'facebook') && (
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-semibold text-slate-700">
                          {activePlatform === 'youtube' ? 'Video Title *' : activePlatform === 'facebook' ? 'Video Title (used only when a video is attached)' : 'Headline / Title (optional)'}
                        </label>
                        {activePlatform === 'youtube' && (
                          <span className={`text-[11px] font-mono ${currentDraft.title.length > 100 ? 'text-rose-600 font-bold' : 'text-slate-400'}`}>
                            {currentDraft.title.length}/100
                          </span>
                        )}
                      </div>
                      <input
                        type="text"
                        value={currentDraft.title}
                        onChange={e => updateCurrentDraft(activeTab, { title: e.target.value })}
                        placeholder={
                          activePlatform === 'youtube'
                            ? 'Enter a catchy YouTube video title...'
                            : activePlatform === 'facebook'
                              ? 'Optional title for a Facebook video'
                              : 'Optional headline shown bold on Telegram & YouTube'
                        }
                        className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none"
                      />
                    </div>
                  )}

                  {/* Main Caption / Description / Message */}
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-semibold text-slate-700">
                        {activePlatform === 'youtube'
                          ? 'Video Description'
                          : activePlatform === 'instagram'
                            ? 'Instagram Caption'
                            : activePlatform === 'telegram'
                              ? 'Telegram Message / Media Caption'
                              : activePlatform === 'facebook'
                                ? 'Facebook Post Text'
                                : 'Post Caption / Body'}
                      </label>
                      <span className="text-[11px] font-mono text-slate-400">
                        {previewFullText.length}
                        {activePlatform === 'youtube'
                          ? ' / 5000'
                          : activePlatform === 'instagram'
                            ? ' / 2200'
                            : activePlatform === 'telegram'
                              ? ` / ${currentDraft.media_url ? '1024' : '4096'}`
                              : activePlatform === 'facebook'
                                ? ' / 63206'
                                : ' chars'}
                      </span>
                    </div>
                    <textarea
                      rows={5}
                      value={currentDraft.content}
                      onChange={e => updateCurrentDraft(activeTab, { content: e.target.value })}
                      placeholder={
                        activePlatform === 'youtube'
                          ? 'Write video description, timestamps, and credits...'
                          : activePlatform === 'instagram'
                            ? 'Write an engaging Instagram caption...'
                            : 'Write your message or announcement...'
                      }
                      className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none resize-y"
                    />
                  </div>

                  {/* Hashtags & Link URL */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-semibold text-slate-700 flex items-center gap-1">
                          <Hash className="w-3.5 h-3.5 text-slate-400" />
                          {activePlatform === 'youtube' ? 'Tags / Hashtags' : 'Hashtags'}
                        </label>
                        {activePlatform === 'instagram' && (
                          <span className="text-[10px] text-slate-400 font-mono">
                            {countHashtags(currentDraft.hashtags, currentDraft.content)}/30
                          </span>
                        )}
                      </div>
                      <input
                        type="text"
                        value={currentDraft.hashtags}
                        onChange={e => updateCurrentDraft(activeTab, { hashtags: e.target.value })}
                        placeholder="#music #guitar #launch"
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none"
                      />
                    </div>

                    <div>
                      <label className="text-xs font-semibold text-slate-700 flex items-center gap-1 mb-1">
                        <Link2 className="w-3.5 h-3.5 text-slate-400" />
                        Link / CTA URL
                      </label>
                      <input
                        type="url"
                        value={currentDraft.link_url}
                        onChange={e => updateCurrentDraft(activeTab, { link_url: e.target.value })}
                        placeholder="https://example.com/offer"
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none"
                      />
                    </div>
                  </div>

                  {/* Persistent Media Upload / URL / Preview Card */}
                  <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
                        <Upload className="w-3.5 h-3.5 text-indigo-600" />
                        Media Attachment
                        {activePlatform === 'youtube' && <span className="text-[10px] text-rose-600 font-bold">(Video Required)</span>}
                        {activePlatform === 'instagram' && <span className="text-[10px] text-rose-600 font-bold">(Image/Video Required)</span>}
                        {(activePlatform === 'telegram' || activePlatform === 'facebook') && <span className="text-[10px] text-slate-400">(Optional)</span>}
                        {!editingPost && activeTab !== 'shared' && currentCustomFlags.media && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 font-semibold">
                            Custom for {activePlatform}
                          </span>
                        )}
                      </label>

                      <div className="flex items-center gap-2">
                        {!editingPost && activeTab !== 'shared' && currentCustomFlags.media && (
                          <button
                            type="button"
                            onClick={() => resetMediaToShared(activeTab)}
                            className="text-[11px] text-indigo-600 hover:underline flex items-center gap-1"
                          >
                            <RotateCcw className="w-3 h-3" /> Use Shared Media
                          </button>
                        )}
                        {(currentDraft.media_url || (currentDraft.media_items?.length || 0) > 0) && (
                          <button
                            type="button"
                            onClick={() =>
                              updateCurrentDraft(activeTab, {
                                media_url: '',
                                media_items: [],
                                media_type: 'text',
                                media_name: '',
                                media_size: 0
                              })
                            }
                            className="text-[11px] text-rose-600 hover:underline flex items-center gap-1 font-semibold"
                          >
                            <Trash2 className="w-3 h-3" /> Clear All Media
                          </button>
                        )}
                      </div>
                    </div>

                    <MultiFileUploader
                      compact
                      ariaLabel="Upload post media files"
                      multiple={activePlatform !== 'youtube'}
                      maxFiles={activePlatform === 'youtube' ? 1 : 10}
                      maxFileSizeBytes={500 * 1024 * 1024}
                      accept={activePlatform === 'youtube' ? '.mp4,.mov,.avi,.mkv,.webm,.m4v,video/*' : '.jpg,.jpeg,.png,.webp,.gif,.mp4,.mov,.avi,.mkv,.webm,.m4v,image/*,video/*'}
                      allowedExtensions={
                        activePlatform === 'youtube'
                          ? ['.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v']
                          : ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v']
                      }
                      hint={
                        activePlatform === 'youtube'
                          ? 'YouTube accepts 1 video file per post (.mp4, .mov, .webm)'
                          : activePlatform === 'instagram'
                            ? 'Select 1 file or 2–10 images/videos for an Instagram Carousel'
                            : activePlatform === 'facebook'
                              ? 'Up to 10 photos (.jpg, .png, .webp), or 1 video (.mp4, .mov) of 3 to 90 seconds'
                              : 'Select 1 video for YouTube, or multiple images/videos for Instagram Carousels, Facebook & Telegram albums'
                      }
                      platformWarnings={[
                        ...(activePlatform === 'shared' && selectedChannels.some(c => c.platform === 'youtube') && (currentDraft.media_items?.length || 0) > 1
                          ? ['YouTube selected: YouTube only accepts 1 video file. Customize your YouTube tab to pick a single video before publishing.']
                          : []),
                        ...currentValidation.warnings
                      ]}
                      uploadHandler={async (file, onProgress) => {
                        setUploadingFor(activeTab);
                        setUploadError(null);
                        try {
                          const uploaded = typeof api.uploadMediaWithProgress === 'function'
                            ? await api.uploadMediaWithProgress(file, onProgress)
                            : await api.uploadMedia(file);
                          return uploaded;
                        } catch (err: any) {
                          setUploadError(err.message || 'Media upload failed');
                          throw err;
                        } finally {
                          setUploadingFor(null);
                        }
                      }}
                      onUploaded={(results) => {
                        const mapped: PostMediaItem[] = results.map((u: any) => ({
                          url: u.url,
                          media_type: u.mediaType === 'video' ? 'video' : 'image',
                          name: u.originalName || u.filename || 'media',
                          mime_type: u.mimeType,
                          size: u.size
                        }));
                        const primary = mapped[0];
                        const primaryKind: 'image' | 'video' = primary?.media_type === 'video' ? 'video' : 'image';
                        updateCurrentDraft(activeTab, {
                          media_items: mapped,
                          media_url: primary?.url || '',
                          media_type: mapped.length > 1
                            ? (activePlatform === 'instagram' ? 'carousel' : activePlatform === 'telegram' ? 'media_group' : primaryKind)
                            : (primary ? primaryKind : 'text'),
                          media_name: mapped.length > 1 ? `${mapped.length} files (${primary?.name || 'Carousel'})` : (primary?.name || ''),
                          media_size: mapped.reduce((s, m) => s + (m.size || 0), 0)
                        });
                      }}
                    />

                    {/* Hidden File Input controlled via Ref (kept for quick single Replace) */}
                    <input
                      ref={fileInputRef}
                      type="file"
                      className="hidden"
                      accept={activePlatform === 'youtube' ? 'video/*' : 'image/*,video/*'}
                      onChange={e => {
                        const f = e.target.files?.[0];
                        e.currentTarget.value = '';
                        if (f) {
                          handleUploadMedia(activeTab, f);
                        }
                      }}
                    />

                    {uploadError && (
                      <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-[11px] text-rose-800 flex items-center gap-1.5">
                        <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                        <span>{uploadError}</span>
                      </div>
                    )}

                    {/* Attached Multi-Media Visual Strip (for Carousels / Albums) */}
                    {(currentDraft.media_items?.length || 0) > 1 && (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {(currentDraft.media_items || []).map((item, idx) => (
                          <div key={`${item.url}-${idx}`} className="relative p-1.5 bg-white border border-slate-200 rounded-lg space-y-1">
                            <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-slate-900/75 text-white text-[10px] font-bold z-10">
                              #{idx + 1}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                const next = (currentDraft.media_items || []).filter((_, i) => i !== idx);
                                const nextFirstKind: 'image' | 'video' = next[0]?.media_type === 'video' ? 'video' : 'image';
                                updateCurrentDraft(activeTab, {
                                  media_items: next,
                                  media_url: next[0]?.url || '',
                                  media_type: next.length > 1
                                    ? (activePlatform === 'instagram' ? 'carousel' : activePlatform === 'telegram' ? 'media_group' : nextFirstKind)
                                    : (next[0] ? nextFirstKind : 'text'),
                                  media_name: next[0]?.name || '',
                                  media_size: next.reduce((s, m) => s + (m.size || 0), 0)
                                });
                              }}
                              aria-label={`Remove media item ${idx + 1}`}
                              className="absolute top-2 right-2 p-0.5 rounded bg-slate-900/75 text-white hover:bg-rose-600 z-10"
                            >
                              <X className="w-3 h-3" />
                            </button>
                            <div className="h-20 rounded bg-slate-100 overflow-hidden flex items-center justify-center">
                              {item.media_type === 'video' ? (
                                <video src={resolveMediaUrl(item.url)} muted playsInline className="w-full h-full object-cover" />
                              ) : (
                                <img src={resolveMediaUrl(item.url)} alt={item.name || `Item ${idx + 1}`} className="w-full h-full object-cover" />
                              )}
                            </div>
                            <p className="text-[10px] text-slate-600 truncate">{item.name || item.url.split('/').pop()}</p>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Attached Single Media Visual Card */}
                    {currentDraft.media_url && (currentDraft.media_items?.length || 0) <= 1 && (
                      <div className="p-2.5 bg-white border border-slate-200 rounded-xl flex items-center gap-3">
                        <div className="w-16 h-16 rounded-lg bg-slate-100 border border-slate-200 overflow-hidden flex items-center justify-center shrink-0">
                          {currentDraft.media_type === 'video' ? (
                            <video
                              src={resolvedPreviewSrc}
                              className="w-full h-full object-cover"
                              muted
                              playsInline
                            />
                          ) : hasMediaLoadErr ? (
                            <ImageIcon className="w-6 h-6 text-amber-500" />
                          ) : (
                            <img
                              src={resolvedPreviewSrc}
                              alt={currentDraft.media_name || 'Attached media'}
                              className="w-full h-full object-cover"
                              onError={() => setMediaLoadErrorUrl(resolvedPreviewSrc)}
                            />
                          )}
                        </div>
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="text-xs font-bold text-slate-900 truncate">
                            {currentDraft.media_name || currentDraft.media_url.split('/').pop() || 'Attached Media'}
                          </div>
                          <div className="text-[11px] text-slate-500 flex items-center gap-2">
                            <span className="uppercase font-semibold text-indigo-600">{currentDraft.media_type}</span>
                            {currentDraft.media_size > 0 && <span>• {formatFileSize(currentDraft.media_size)}</span>}
                          </div>
                          <div className="text-[10px] font-mono text-slate-400 truncate">{currentDraft.media_url}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => fileInputRef.current?.click()}
                          disabled={uploadingFor !== null}
                          className="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-[11px] font-semibold flex items-center gap-1 shrink-0 disabled:opacity-50"
                        >
                          <RefreshCw className="w-3 h-3" /> Replace
                        </button>
                      </div>
                    )}

                    <div className="flex flex-col sm:flex-row gap-2">
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={uploadingFor !== null}
                        className="px-3 py-2 bg-white border border-slate-200 hover:border-indigo-400 rounded-lg text-xs font-semibold text-slate-700 cursor-pointer flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-50"
                      >
                        {uploadingFor === activeTab ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-600" />
                            <span>Uploading...</span>
                          </>
                        ) : (
                          <>
                            <Upload className="w-3.5 h-3.5 text-indigo-600" />
                            <span>{currentDraft.media_url ? 'Replace File' : 'Upload File'}</span>
                          </>
                        )}
                      </button>

                      <input
                        type="text"
                        value={currentDraft.media_url}
                        onChange={e => {
                          const val = e.target.value;
                          const inferred = inferMediaType(val);
                          updateCurrentDraft(activeTab, {
                            media_url: val,
                            media_type: inferred,
                            media_name: val.trim() ? val.trim().split('/').pop() || 'Media URL' : '',
                            media_size: 0
                          });
                        }}
                        placeholder="/uploads/... or https://..."
                        className="flex-1 px-3 py-2 rounded-lg border border-slate-200 bg-white text-xs outline-none"
                      />

                      <select
                        value={currentDraft.media_type}
                        onChange={e => updateCurrentDraft(activeTab, { media_type: e.target.value as any })}
                        className="px-2.5 py-2 rounded-lg border border-slate-200 bg-white text-xs font-medium"
                      >
                        <option value="text">Text</option>
                        <option value="image">Image</option>
                        <option value="video">Video</option>
                      </select>
                    </div>
                  </div>

                  {/* YouTube Privacy OR Telegram Link Preview / Button */}
                  {(activePlatform === 'shared' || activePlatform === 'youtube') && (
                    <div className="flex items-center justify-between p-3 bg-slate-50 border border-slate-200 rounded-xl">
                      <span className="text-xs font-semibold text-slate-700">YouTube Visibility</span>
                      <select
                        value={currentDraft.privacy_status}
                        onChange={e => updateCurrentDraft(activeTab, { privacy_status: e.target.value as any })}
                        className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold"
                      >
                        <option value="public">Public</option>
                        <option value="unlisted">Unlisted</option>
                        <option value="private">Private</option>
                      </select>
                    </div>
                  )}

                  {activePlatform === 'telegram' && (
                    <div className="p-3.5 bg-sky-50/70 border border-sky-200 rounded-xl space-y-2.5">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-sky-900">Telegram Message Options</span>
                        <label className="flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={currentDraft.disableLinkPreview}
                            onChange={e => updateCurrentDraft(activeTab, { disableLinkPreview: e.target.checked })}
                            className="rounded border-slate-300 text-indigo-600"
                          />
                          Disable Link Preview
                        </label>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={currentDraft.ctaButtonText}
                          onChange={e => updateCurrentDraft(activeTab, { ctaButtonText: e.target.value })}
                          placeholder="Inline Button Label (optional)"
                          className="px-3 py-1.5 rounded-lg border border-sky-200 bg-white text-xs outline-none"
                        />
                        <input
                          type="url"
                          value={currentDraft.ctaButtonUrl}
                          onChange={e => updateCurrentDraft(activeTab, { ctaButtonUrl: e.target.value })}
                          placeholder="Button URL (https://...)"
                          className="px-3 py-1.5 rounded-lg border border-sky-200 bg-white text-xs outline-none"
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* Right: Live Platform-Specific Preview */}
                <div className="lg:col-span-5">
                  <div className="sticky top-0 bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                        Live {activePlatform === 'shared' ? 'Post' : activePlatform.toUpperCase()} Preview
                      </span>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-white border border-slate-200 font-semibold text-slate-600">
                        {activeChannel?.display_name || 'Shared Draft'}
                      </span>
                    </div>

                    {/* Preview Frame */}
                    {activePlatform === 'youtube' ? (
                      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs">
                        <div className="aspect-video bg-slate-900 flex items-center justify-center text-slate-400 overflow-hidden">
                          {currentDraft.media_url ? (
                            currentDraft.media_type === 'video' ? (
                              <video
                                src={resolvedPreviewSrc}
                                controls
                                className="w-full h-full object-contain bg-black"
                              />
                            ) : (
                              <div className="text-center p-3 text-amber-300 text-xs">
                                <AlertCircle className="w-6 h-6 mx-auto mb-1" />
                                Attached file is an image; YouTube requires a video file.
                              </div>
                            )
                          ) : (
                            <div className="text-center text-xs">
                              <Video className="w-8 h-8 mx-auto text-slate-500 mb-1" />
                              No video uploaded yet
                            </div>
                          )}
                        </div>
                        <div className="p-3 space-y-1.5">
                          <h4 className="text-sm font-bold text-slate-900 line-clamp-2">
                            {currentDraft.title || 'Untitled YouTube Video'}
                          </h4>
                          <div className="flex items-center gap-2 text-[11px] text-slate-500">
                            <span>{activeChannel?.display_name || 'Your Channel'}</span>
                            <span>•</span>
                            <span className="capitalize">{currentDraft.privacy_status}</span>
                          </div>
                          <p className="text-xs text-slate-600 whitespace-pre-wrap line-clamp-5">
                            {previewFullText || 'Your video description will appear here...'}
                          </p>
                        </div>
                      </div>
                    ) : activePlatform === 'instagram' ? (
                      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs">
                        <div className="px-3 py-2 border-b border-slate-100 flex items-center gap-2">
                          <div className="w-6 h-6 rounded-full bg-gradient-to-tr from-amber-400 via-pink-500 to-purple-600" />
                          <span className="text-xs font-bold text-slate-900">
                            {activeChannel?.username || activeChannel?.display_name || '@instagram'}
                          </span>
                        </div>
                        <div className="aspect-square bg-slate-100 flex items-center justify-center overflow-hidden">
                          {currentDraft.media_url ? (
                            currentDraft.media_type === 'video' ? (
                              <video
                                src={resolvedPreviewSrc}
                                controls
                                className="w-full h-full object-cover bg-black"
                              />
                            ) : hasMediaLoadErr ? (
                              <div className="text-center text-amber-600 text-xs p-4">
                                <ImageIcon className="w-8 h-8 mx-auto mb-1" />
                                Attached: {currentDraft.media_name || currentDraft.media_url}
                              </div>
                            ) : (
                              <img
                                src={resolvedPreviewSrc}
                                alt="Instagram preview"
                                className="w-full h-full object-cover"
                                onError={() => setMediaLoadErrorUrl(resolvedPreviewSrc)}
                              />
                            )
                          ) : (
                            <div className="text-center text-slate-400 text-xs p-4">
                              <ImageIcon className="w-8 h-8 mx-auto mb-1" />
                              Instagram requires an image or video
                            </div>
                          )}
                        </div>
                        <div className="p-3 text-xs text-slate-800 whitespace-pre-wrap break-words max-h-40 overflow-y-auto">
                          <span className="font-bold mr-1.5">{activeChannel?.username || 'account'}</span>
                          {previewFullText || 'Write an Instagram caption...'}
                        </div>
                      </div>
                    ) : activePlatform === 'facebook' ? (
                      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs">
                        <div className="px-3 py-2 flex items-center gap-2">
                          <div className="w-7 h-7 rounded-full bg-blue-600 text-white flex items-center justify-center">
                            <ThumbsUp className="w-3.5 h-3.5" />
                          </div>
                          <span className="text-xs font-bold text-slate-900">{activeChannel?.display_name || 'Your Page'}</span>
                        </div>
                        <p className="px-3 pb-3 text-xs text-slate-800 whitespace-pre-wrap break-words max-h-40 overflow-y-auto">
                          {previewFullText || 'Your Facebook post will appear here...'}
                        </p>
                        {currentDraft.media_url && currentDraft.media_type === 'video' ? (
                          <video src={resolvedPreviewSrc} controls className="w-full max-h-64 object-contain bg-black" />
                        ) : currentDraft.media_url ? (
                          <div className="relative bg-slate-100">
                            <img
                              src={resolvedPreviewSrc}
                              alt="Facebook preview"
                              className="w-full max-h-64 object-cover"
                              onError={() => setMediaLoadErrorUrl(resolvedPreviewSrc)}
                            />
                            {(currentDraft.media_items?.length || 0) > 1 && (
                              <span className="absolute bottom-2 right-2 rounded-md bg-slate-900/70 px-2 py-0.5 text-[11px] font-semibold text-white">
                                +{(currentDraft.media_items?.length || 1) - 1} more
                              </span>
                            )}
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <div className="bg-gradient-to-br from-sky-50 to-slate-100 border border-sky-200 rounded-xl p-3 space-y-2">
                        <div className="bg-white rounded-xl rounded-tl-none p-3 shadow-xs border border-slate-200 space-y-2">
                          {currentDraft.media_url && (
                            <div className="rounded-lg overflow-hidden bg-slate-100 border border-slate-200">
                              {currentDraft.media_type === 'video' ? (
                                <video
                                  src={resolvedPreviewSrc}
                                  controls
                                  className="w-full max-h-48 object-contain bg-black"
                                />
                              ) : hasMediaLoadErr ? (
                                <div className="p-2 text-xs text-slate-600 flex items-center gap-2">
                                  <Film className="w-4 h-4 text-sky-600" />
                                  <span className="truncate">{currentDraft.media_name || currentDraft.media_url}</span>
                                </div>
                              ) : (
                                <img
                                  src={resolvedPreviewSrc}
                                  alt="Media preview"
                                  className="w-full max-h-48 object-cover"
                                  onError={() => setMediaLoadErrorUrl(resolvedPreviewSrc)}
                                />
                              )}
                            </div>
                          )}
                          {currentDraft.title && (
                            <div className="text-xs font-bold text-slate-900">{currentDraft.title}</div>
                          )}
                          <p className="text-xs text-slate-700 whitespace-pre-wrap break-words">
                            {previewFullText || 'Your Telegram / Shared post preview will appear here...'}
                          </p>
                          {currentDraft.link_url && !currentDraft.disableLinkPreview && (
                            <div className="border-l-2 border-sky-500 pl-2 py-0.5 text-[11px] text-sky-700 bg-sky-50/50 rounded-r">
                              Link preview enabled: {currentDraft.link_url}
                            </div>
                          )}
                        </div>
                        {currentDraft.ctaButtonText.trim() && (
                          <div className="bg-white/90 border border-sky-200 rounded-lg py-1.5 px-3 text-center text-xs font-semibold text-sky-700 shadow-2xs">
                            {currentDraft.ctaButtonText.trim()} ↗
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Calendar className="w-4 h-4 text-slate-400" />
            <input
              type="datetime-local"
              value={scheduledAt}
              onChange={e => setScheduledAt(e.target.value)}
              className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-slate-200 bg-white text-xs font-semibold text-slate-600 hover:bg-slate-100"
            >
              Cancel
            </button>

            {editingPost ? (
              <>
                <button
                  type="button"
                  disabled={submitting || uploadingFor !== null}
                  onClick={() => handleSaveEditedPost('save')}
                  className="px-4 py-2 rounded-xl border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  Save Changes
                </button>
                <button
                  type="button"
                  disabled={submitting || uploadingFor !== null}
                  onClick={() => handleSaveEditedPost('publish_now')}
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                >
                  {submitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                  Publish Now
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={submitting || uploadingFor !== null || selectedChannels.length === 0}
                  onClick={() => handleSubmitAll('draft')}
                  className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  Save Draft
                </button>
                <button
                  type="button"
                  disabled={submitting || uploadingFor !== null || selectedChannels.length === 0}
                  onClick={() => handleSubmitAll('schedule')}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Calendar className="w-3.5 h-3.5" />
                  Schedule All ({selectedChannels.length})
                </button>
                <button
                  type="button"
                  disabled={submitting || uploadingFor !== null || selectedChannels.length === 0}
                  onClick={() => handleSubmitAll('publish_now')}
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50 shadow-xs"
                >
                  {submitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                  Publish All Now
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
