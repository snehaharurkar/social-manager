export interface Channel {
  id: string;
  platform: 'youtube' | 'instagram' | 'facebook' | 'telegram';
  platform_id: string;
  display_name: string;
  custom_label?: string | null;
  username?: string;
  avatar_url?: string;
  status: 'active' | 'needs_reauth' | 'paused';
  token_expires_at?: number;
  isTokenValid: boolean;
  meta?: {
    subscriberCount?: string;
    videoCount?: string;
    viewCount?: string;
    customUrl?: string;
    description?: string;
    targetChatId?: string;
    autoReplyEnabled?: boolean;
    auto_reply_enabled?: boolean;
    publishingEnabled?: boolean;
    publishing_enabled?: boolean;
    privacyStatus?: string;
    entityType?: 'bot' | 'destination';
    botChannelId?: string;
    botName?: string;
    destType?: string;
    lastError?: string;
    lastTestedAt?: string;
    aiConfig?: Record<string, any>;
    [key: string]: any;
  };
  created_at: string;
}

export interface TelegramDestination {
  id: number;
  label: string;
  chat_id: string;
  dest_type: 'channel' | 'group' | 'supergroup' | string;
  bot_channel_id: string;
  bot_name?: string;
  bot_username?: string;
  bot_status?: string;
  title?: string;
  username?: string | null;
  can_post: number;
  member_status?: string;
  status: 'active' | 'error' | string;
  last_error?: string | null;
  is_active: number;
  created_at: string;
}

export interface TelegramBotAccount extends Channel {
  aiConfig?: {
    botName?: string;
    autoReplyEnabled?: boolean;
    autoWelcomeMenu?: boolean;
    provider?: string;
    model?: string;
    personality?: string;
    style?: string;
    welcomeMessage?: string;
    fallbackMessage?: string;
    knowledgeBase?: string;
    handoffKeywords?: string;
    handoffMessage?: string;
  };
  destinationsCount?: number;
  subscribersCount?: number;
}

export interface UploadedMediaFile {
  filename: string;
  originalName: string;
  size: number;
  mimeType: string;
  mediaType: 'video' | 'image' | 'document' | 'audio';
  url: string;
  localPath?: string;
  assetId?: string;
  storageDriver?: string;
}

export interface TelegramMediaItem {
  url: string;
  type: 'photo' | 'video' | 'document';
  name?: string;
  mimeType?: string;
  size?: number;
}

export interface PostMediaItem {
  url: string;
  media_type: 'image' | 'video' | 'document';
  name?: string;
  mime_type?: string;
  size?: number;
}

export interface TelegramMessageDraft {
  id?: number;
  botChannelId: string;
  draftName: string;
  messageType: 'text' | 'photo' | 'video' | 'document' | 'poll' | 'quiz';
  sendMode: 'now' | 'schedule' | 'broadcast';
  targetMode: 'private' | 'destinations' | 'manual';
  destinationIds: number[];
  chatId: string;
  audience: 'subscribers' | 'channel' | 'selected_destinations' | 'all';
  targetStatus: string;
  title: string;
  content: string;
  mediaUrl: string;
  mediaItems?: TelegramMediaItem[];
  linkUrl: string;
  disableLinkPreview: boolean;
  keyboardType: 'none' | 'inline' | 'reply';
  buttonRows: Array<Array<{ text: string; actionType: 'url' | 'callback'; value: string }>>;
  oneTimeReplyKeyboard: boolean;
  replyMarkup?: any;
  pollConfig?: any;
  scheduledAt?: string;
  repeatInterval?: 'none' | 'daily' | 'weekly';
  createdAt?: string;
  updatedAt?: string;
}

export interface Rule {
  id: number;
  name: string;
  platform: 'all' | 'youtube' | 'instagram' | 'facebook' | 'telegram';
  trigger_type: 'contains' | 'exact' | 'starts_with' | 'regex';
  keywords: string;
  reply_template: string;
  use_ai_polish: number;
  ai_prompt?: string;
  cooldown_seconds: number;
  is_active: number;
  match_count: number;
  created_at: string;
}

export interface ScheduledPost {
  id: number;
  platform: 'youtube' | 'instagram' | 'facebook' | 'telegram';
  channel_id: string | number;
  channel_name?: string;
  channel_avatar?: string;
  title?: string;
  content: string;
  media_url?: string;
  media_items?: PostMediaItem[];
  media_items_json?: string | PostMediaItem[];
  privacy_status?: 'public' | 'unlisted' | 'private';
  media_type?: 'video' | 'image' | 'text' | 'carousel' | 'media_group';
  hashtags?: string;
  link_url?: string;
  platform_meta_json?: string;
  published_url?: string;
  scheduled_at: string;
  status: 'pending' | 'published' | 'failed' | 'draft' | 'publishing' | 'unknown';
  published_at?: string;
  error_message?: string;
  is_draft?: number;
  retry_count?: number;
  tags?: string;
  batch_id?: string;
  created_at: string;
}

export interface CommentItem {
  id: string;
  platform: 'youtube' | 'instagram' | 'facebook' | 'telegram';
  channel_id: string;
  video_or_post_id: string;
  post_title?: string;
  author_name: string;
  author_avatar?: string;
  text: string;
  replied: number;
  reply_text?: string;
  published_at: string;
}

export interface ActivityLog {
  id: number;
  platform: string;
  event_type: string;
  status: string;
  details: string;
  created_at: string;
}

export interface DashboardStats {
  activeChannels: number;
  activeRules: number;
  totalReplies: number;
  pendingScheduled: number;
  totalComments: number;
}

export interface WhatsAppAccount {
  id: string;
  workspace_id?: string;
  account_name: string;
  business_name: string;
  phone_number: string;
  connection_type: 'cloud_api' | `bsp_${string}`;
  /** Present only when the number is connected through a partner service. */
  bsp?: {
    provider: string;
    label: string;
    config: Record<string, string>;
    savedSecrets: string[];
    hasWebhookSecret: boolean;
    webhookHint: string;
  };
  meta_app_id?: string;
  embedded_signup_config_id?: string;
  phone_number_id: string;
  waba_id: string;
  verify_token: string;
  hasAccessToken: boolean;
  hasAppSecret: boolean;
  maskedAccessToken?: string;
  maskedAppSecret?: string;
  token_status?: 'valid' | 'invalid' | 'expired' | 'missing' | 'unverified' | 'error' | 'unknown';
  permissions?: string[];
  required_permissions?: string[];
  webhook_subscribed?: boolean;
  connection_health?: Record<string, any>;
  profile_picture_url?: string | null;
  businessProfile?: Record<string, any>;
  status: string;
  last_error?: string | null;
  last_tested_at?: string | null;
  last_connected_at?: string | null;
  last_webhook_at?: string | null;
  webhook_status?: string;
  is_default: boolean;
  aiConfig: Record<string, any>;
  welcomeConfig: Record<string, any>;
  messagingSettings: Record<string, any>;
  ecommerceConfig: Record<string, any>;
  created_at: string;
  updated_at: string;
}

export interface WhatsAppBspProvider {
  id: string;
  label: string;
  docsUrl: string;
  webhookHint: string;
  supportsWebhookSecret: boolean;
  fields: { key: string; label: string; secret: boolean; required?: boolean; help?: string; placeholder?: string }[];
}

export interface WhatsAppBspWebhook {
  path: string;
  url: string | null;
  publicAddressReady: boolean;
  hint: string;
}

export interface WhatsAppContact {
  id: number;
  account_id?: string;
  account_name?: string;
  account_phone?: string;
  phone_number: string;
  name?: string;
  email?: string | null;
  location?: string | null;
  source: string;
  status: 'new' | 'contacted' | 'engaged' | 'escalated' | 'closed' | 'converted';
  tags?: string;
  notes?: string;
  opt_in_status?: 'opted_in' | 'opted_out' | 'pending';
  assigned_to?: string | null;
  owner?: string | null;
  lead_quality?: 'hot' | 'warm' | 'cold';
  lead_score?: number;
  intent?: string | null;
  budget?: string | null;
  requirements?: string | null;
  urgency?: string | null;
  ai_paused?: number;
  ai_last_summary?: string | null;
  is_important?: number;
  conversation_status?: 'open' | 'pending' | 'resolved';
  unread_count?: number;
  within_24h_window?: boolean;
  last_message?: string;
  last_direction?: 'inbound' | 'outbound';
  last_msg_status?: string;
  last_message_at?: string;
  last_contacted_at?: string;
  created_at: string;
}

export interface WhatsAppMessage {
  id: string;
  account_id?: string;
  phone_number: string;
  direction: 'inbound' | 'outbound';
  sender_name?: string;
  message_type?: string;
  message_text: string;
  media_url?: string | null;
  media_mime?: string | null;
  media_filename?: string | null;
  interactive_json?: string | null;
  template_name?: string | null;
  ai_generated?: number;
  model_used?: string | null;
  status: 'sent' | 'delivered' | 'read' | 'received' | 'failed';
  delivery_error?: string | null;
  is_escalated: number;
  created_at: string;
}

export interface WhatsAppSettings {
  WHATSAPP_AUTO_REPLY_ENABLED: string;
  WHATSAPP_PHONE_NUMBER_ID: string;
  WHATSAPP_ACCESS_TOKEN: string;
  WHATSAPP_VERIFY_TOKEN: string;
  WHATSAPP_HUMAN_HELP_NAME: string;
  WHATSAPP_HUMAN_HELP_PHONE: string;
  WHATSAPP_HUMAN_HELP_EMAIL: string;
  WHATSAPP_WELCOME_MESSAGE: string;
  WHATSAPP_KNOWLEDGE_BASE: string;
}

export interface InstagramLead {
  id: number;
  ig_username: string;
  full_name?: string;
  source: 'direct_message' | 'post_comment' | 'story_reply' | 'manual';
  status: 'new' | 'contacted' | 'qualified' | 'customer' | 'escalated';
  tags?: string;
  notes?: string;
  last_interaction_at?: string;
  created_at: string;
}

export interface InstagramMessage {
  id: string;
  ig_username: string;
  direction: 'inbound' | 'outbound';
  sender_name?: string;
  message_text: string;
  status: 'sent' | 'delivered' | 'read' | 'received' | 'failed';
  is_escalated: number;
  created_at: string;
}

export interface InstagramSettings {
  INSTAGRAM_AUTO_REPLY_ENABLED: string;
  INSTAGRAM_HUMAN_HELP_NAME: string;
  INSTAGRAM_HUMAN_HELP_PHONE: string;
  INSTAGRAM_HUMAN_HELP_EMAIL: string;
  INSTAGRAM_HUMAN_HELP_HANDLE: string;
  INSTAGRAM_WELCOME_MESSAGE: string;
  INSTAGRAM_KNOWLEDGE_BASE: string;
  INSTAGRAM_VERIFY_TOKEN: string;
}

export interface TelegramLead {
  id: number;
  chat_id: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  source: 'bot_direct' | 'channel' | 'group' | 'manual';
  status: 'new' | 'contacted' | 'qualified' | 'customer' | 'escalated';
  tags?: string;
  notes?: string;
  last_interaction_at?: string;
  created_at: string;
}

export interface TelegramMessage {
  id: string;
  chat_id: string;
  direction: 'inbound' | 'outbound';
  sender_name?: string;
  message_text: string;
  status: 'sent' | 'delivered' | 'received' | 'failed';
  is_escalated: number;
  created_at: string;
}

export interface TelegramSettings {
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_BOT_USERNAME: string;
  TELEGRAM_CHANNEL_ID: string;
  TELEGRAM_AUTO_REPLY_ENABLED: string;
  TELEGRAM_HUMAN_HELP_NAME: string;
  TELEGRAM_HUMAN_HELP_PHONE: string;
  TELEGRAM_HUMAN_HELP_EMAIL: string;
  TELEGRAM_HUMAN_HELP_HANDLE: string;
  TELEGRAM_WELCOME_MESSAGE: string;
  TELEGRAM_KNOWLEDGE_BASE: string;
}

export type CallingProviderId = 'vapi' | 'retell' | 'omnidimension';

export interface ProviderCapability {
  supportsRecordings: boolean;
  supportsTranscripts: boolean;
  supportsEndingCall: boolean;
  supportsDynamicPrompts: boolean;
  supportsWebhooks: boolean;
}

export interface ProviderStatusCard {
  id: CallingProviderId;
  name: string;
  isActive: boolean;
  isConfigured: boolean;
  missingFields: string[];
  details: {
    apiKeyConfigured?: boolean;
    agentConfigured?: boolean;
    phoneConfigured?: boolean;
    agentId?: string;
    assistantId?: string;
    phoneNumber?: string;
    phoneNumberId?: string;
    assistantName?: string;
    phoneNumberName?: string;
  };
  capabilities: ProviderCapability;
}

export interface RemoteAssistant {
  id: string;
  name: string;
  model?: string;
  voice?: string;
}

export interface RemotePhoneNumber {
  id: string;
  number: string;
  name?: string;
  provider?: string;
  status?: string;
}

export type CallingLeadStatus = 'pending' | 'queued' | 'calling' | 'interested' | 'needs_follow_up' | 'busy' | 'no_answer' | 'completed' | 'not_interested' | 'failed' | 'dnc';

export interface CallingLead {
  id: number;
  campaign_id: number;
  name: string;
  phone_number: string;
  email?: string;
  company?: string;
  interest?: string;
  lead_source?: string;
  consent_status?: string;
  do_not_contact?: number;
  custom_fields?: any;
  interest_level?: string;
  last_call_outcome?: string;
  end_reason?: string;
  notes?: string;
  call_status: CallingLeadStatus;
  call_duration?: number;
  call_attempts: number;
  last_called_at?: string;
  call_transcript?: string;
  recording_url?: string;
  external_call_id?: string;
  provider?: CallingProviderId;
  follow_up_date?: string;
  follow_up_notes?: string;
  follow_up_status?: 'pending' | 'completed' | 'cancelled';
  created_at: string;
  updated_at: string;
  campaign_title?: string;
}

export interface CallingCampaign {
  id: number;
  title: string;
  file_name?: string;
  total_leads: number;
  completed_calls: number;
  status: 'idle' | 'running' | 'paused' | 'completed' | 'calling';
  call_script: string;
  delay_seconds: number;
  assistant_id?: string;
  provider?: CallingProviderId;
  max_attempts?: number;
  batch_size?: number;
  calling_window_start?: string;
  calling_window_end?: string;
  timezone?: string;
  concurrency_limit?: number;
  created_at: string;
  updated_at: string;
  total_lead_count?: number;
  pending_count?: number;
  completed_count?: number;
  interested_count?: number;
  failed_count?: number;
}

export interface CallingDiagnostics {
  timestamp: string;
  apiKeyConfigured: boolean;
  apiKeyMasked: string | null;
  apiKeyValid: boolean;
  callingMode: string;
  assistants: Array<{
    id: string;
    name: string;
    model: string;
    voice: string;
  }>;
  selectedAssistantId: string;
  selectedAssistant: any;
  phoneNumbers: Array<{
    id: string;
    number: string;
    provider: string;
    name: string;
    status: string;
  }>;
  selectedPhoneNumberId: string;
  selectedPhoneNumber: any;
  outboundCapability: {
    supportedCountryCodes: string[];
    canCallIndia: boolean;
    canCallUS: boolean;
    reason: string;
  };
  recentCalls: Array<{
    id: string;
    status: string;
    endedReason: string | null;
    destination: string;
    createdAt: string;
  }>;
  issues: Array<{
    level: 'error' | 'warning' | 'info';
    component: string;
    message: string;
  }>;
  recommendations: string[];
}

export interface CallingSettings {
  agentName: string;
  defaultScript: string;
  systemPrompt?: string;
  delayBetweenCalls: number;
  voiceGender: string;
  callingMode?: 'live' | 'simulation';
  callingProvider?: 'vapi' | 'twilio';
  vapiApiKey?: string;
  vapiPhoneNumberId?: string;
  vapiAssistantId?: string;
  twilioAccountSid?: string;
  twilioAuthToken?: string;
  twilioPhoneNumber?: string;
}

export interface ParsedSheetPreview {
  success: boolean;
  fileName: string;
  storedFileName: string;
  filePath: string;
  sheetName: string;
  totalRows: number;
  validCallableLeads: number;
  excludedLeadsCount: number;
  missingPhoneCount: number;
  missingConsentCount: number;
  duplicateCount: number;
  skippedRowsCount: number;
  detectedColumns: string[];
  headerRowIndex: number;
  suggestedMapping: {
    nameCol: string;
    phoneCol: string;
    emailCol: string;
    interestCol: string;
    notesCol: string;
    consentCol: string;
  };
  currentMapping?: {
    nameCol: string;
    phoneCol: string;
    emailCol: string;
    interestCol: string;
    notesCol: string;
    consentCol: string;
  };
  sampleRows: Array<Record<string, string>>;
  parsedRows?: any[];
  validLeads?: Array<{
    rowIndex: number;
    name: string;
    phone_number: string;
    email?: string;
    interest?: string;
    notes?: string;
    consent?: string;
    is_callable: boolean;
    exclusion_reason?: string | null;
    follow_up_date?: string | null;
  }>;
}

export interface FollowUpsResponse {
  success: boolean;
  followUps: CallingLead[];
  counts: {
    total: number;
    overdue: number;
    today: number;
    upcoming: number;
    completed: number;
  };
  categorized: {
    overdue: CallingLead[];
    today: CallingLead[];
    upcoming: CallingLead[];
    completed: CallingLead[];
  };
}

export interface CrmLead {
  id: string;
  original_id: number;
  platform: 'calling' | 'whatsapp' | 'instagram' | 'telegram';
  name: string;
  identifier: string;
  contact_details: string;
  email?: string | null;
  source: string;
  stage: 'new' | 'contacted' | 'interested' | 'qualified' | 'converted' | 'lost';
  status: string;
  interest?: string;
  tags: string[];
  notes?: string;
  score: number;
  follow_up_date?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface CrmStats {
  totalLeads: number;
  byPlatform: {
    all?: number;
    calling?: number;
    whatsapp?: number;
    instagram?: number;
    telegram?: number;
    youtube?: number;
    manual?: number;
    website?: number;
    [key: string]: number | undefined;
  };
  byStage: {
    new: number;
    contacted: number;
    interested: number;
    qualified: number;
    converted: number;
    lost: number;
  };
}

export interface BrandKnowledgeItem {
  id: number;
  title: string;
  category: 'faq' | 'curriculum' | 'policy' | 'voice';
  content: string;
  tags?: string;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface BrandVoiceSettings {
  brandName: string;
  brandDescription: string;
  brandTone: string;
  restrictedTopics: string;
  humanEscalationName: string;
  humanEscalationPhone: string;
  humanEscalationEmail: string;
}

export interface AnalyticsOverview {
  totalComments: number;
  repliedComments: number;
  responseRate: number;
  totalPosts: number;
  publishedPosts: number;
  pendingPosts: number;
  failedPosts: number;
  totalExecs: number;
  successExecs: number;
  failedExecs: number;
  autoSuccessRate: number;
  callingLeads: number;
  completedCalls: number;
  callDurationMinutes: number;
  waMessages: number;
  igMessages: number;
  tgMessages: number;
  activeChannels: number;
}

export interface AnalyticsTimeseriesPoint {
  date: string;
  label: string;
  comments: number;
  posts: number;
  activity: number;
  leads: number;
}

export interface AutomationExecution {
  id: number;
  rule_id?: number | null;
  rule_name: string;
  platform: string;
  trigger_type: string;
  input_content: string;
  author_name: string;
  status: 'success' | 'failed' | 'simulated' | 'skipped';
  action_taken: string;
  output_content?: string;
  execution_time_ms: number;
  error_details?: string | null;
  created_at: string;
}

export interface AutomationTemplate {
  id: string;
  name: string;
  description: string;
  platform: 'all' | 'youtube' | 'instagram' | 'facebook' | 'telegram';
  trigger_type: 'contains' | 'exact' | 'starts_with' | 'regex';
  keywords: string;
  reply_template: string;
  use_ai_polish: number;
  ai_prompt: string;
}

export interface AppNotification {
  id: number;
  title: string;
  message: string;
  category: 'publishing' | 'scheduler' | 'account' | 'sync' | 'automation' | 'lead' | 'calling' | 'telegram' | 'system' | 'general';
  level: 'info' | 'success' | 'warning' | 'error';
  is_read: number;
  link_tab?: string | null;
  link_id?: string | null;
  metadata_json?: string | null;
  created_at: string;
}

export interface PlatformPostOverride {
  title?: string;
  content?: string;
  media_url?: string;
  media_items?: PostMediaItem[];
  media_type?: 'video' | 'image' | 'text' | 'carousel' | 'media_group';
  privacy_status?: 'public' | 'unlisted' | 'private';
  hashtags?: string;
  link_url?: string;
  scheduled_at?: string;
  platform_meta?: {
    disableLinkPreview?: boolean;
    replyMarkup?: any;
    [key: string]: any;
  };
}

export interface MultiPublishRequest {
  channel_ids: (string | number)[];
  title?: string;
  content?: string;
  media_url?: string;
  media_items?: PostMediaItem[];
  media_type?: string;
  scheduled_at?: string;
  privacy_status?: string;
  hashtags?: string;
  link_url?: string;
  platform_meta?: Record<string, any>;
  platform_overrides?: Record<string, PlatformPostOverride>;
  action: 'publish_now' | 'schedule';
  is_draft?: boolean;
}

export interface MultiPublishResult {
  success: boolean;
  batchId: string;
  action: string;
  summary?: {
    total: number;
    successful: number;
    failed: number;
  };
  results?: Array<{
    id: number;
    platform: string;
    channel_name: string;
    channel_id: string | number;
    status: 'published' | 'failed' | 'pending';
    published_url?: string;
    error?: string;
  }>;
}

export interface YouTubeAnalyticsData {
  channels: Array<{
    id: number;
    name: string;
    subscribers: number | string;
    totalViews: number | string;
    totalVideos: number | string;
    avatar?: string;
  }>;
  metrics: {
    totalPublished: number;
    failedUploads: number;
    totalComments: number;
    repliedComments: number;
    responseRate: number;
  };
  topVideos: Array<{
    id: number;
    title: string;
    content: string;
    published_url?: string;
    scheduled_at: string;
    status: string;
  }>;
}

export interface InstagramAnalyticsData {
  channels: Array<{
    id: number;
    name: string;
    provider: string;
    followers: string | number;
    avatar?: string;
  }>;
  metrics: {
    totalPublished: number;
    failedPosts: number;
    totalDMs: number;
    inboundDMs: number;
    outboundDMs: number;
    leadsCaptured: number;
  };
  notice: string;
  recentPosts: Array<{
    id: number;
    title?: string;
    content: string;
    media_url?: string;
    published_url?: string;
    scheduled_at: string;
    status: string;
  }>;
}

export interface TelegramAnalyticsData {
  channels: Array<{
    id: number;
    name: string;
    channelId: string;
    status: string;
  }>;
  metrics: {
    totalPublished: number;
    failedPosts: number;
    totalMessages: number;
    inboundMessages: number;
    outboundMessages: number;
    leadsCaptured: number;
  };
  notice: string;
}

export interface UnifiedAnalyticsData {
  comparisonTable: Array<{
    platform: string;
    publishedCount: number;
    failedCount: number;
    leadsGenerated: number;
    interactionMetricName: string;
    interactionValue: number;
  }>;
  totalContentPublished: number;
  totalLeadsGenerated: number;
  metricDefinitions: {
    youtubeViews: string;
    instagramReach: string;
    telegramActivity: string;
  };
}

export interface TelegramChannelVerification {
  success: boolean;
  chatId: string;
  title: string;
  type: string;
  username?: string | null;
  description?: string | null;
  memberStatus: string;
  isAdministrator: boolean;
  canPost: boolean;
  botUsername: string;
}

// ============================================================================
// EMAIL AUTOMATION & MARKETING TYPES
// ============================================================================
export interface EmailAccount {
  id: string;
  provider: 'gmail_oauth' | 'microsoft_oauth' | 'smtp_imap';
  email_address: string;
  display_name: string;
  custom_label?: string | null;
  avatar_url?: string | null;
  sender_name?: string;
  reply_to?: string;
  signature_html?: string;
  is_default: number;
  daily_limit: number;
  sent_today: number;
  last_sent_date?: string | null;
  smtp_host?: string | null;
  smtp_port?: number | null;
  smtp_secure?: number;
  smtp_user?: string | null;
  imap_host?: string | null;
  imap_port?: number | null;
  imap_secure?: number;
  imap_user?: string | null;
  hasSmtpPassword?: boolean;
  hasImapPassword?: boolean;
  hasOAuthToken?: boolean;
  status: 'active' | 'needs_reauth' | 'error' | 'paused';
  last_error?: string | null;
  last_synced_at?: string | null;
  provider_account_id?: string | null;
  connected_at?: string | null;
  last_reauth_at?: string | null;
  created_at: string;
}

export interface GmailOAuthConfig {
  clientId: string;
  hasClientSecret: boolean;
  maskedSecret: string;
  redirectUri: string;
  customRedirectUri: string;
  backendOrigin?: string;
  status: 'configured' | 'partial' | 'not_configured';
  updatedAt?: string | null;
  requiredScopes?: string[];
}

export interface EmailMessage {
  id: number;
  account_id: string;
  account_email?: string;
  account_label?: string;
  provider_message_id?: string | null;
  thread_id?: string | null;
  message_id_header?: string | null;
  in_reply_to?: string | null;
  references_header?: string | null;
  folder: 'inbox' | 'sent' | 'drafts' | 'scheduled' | 'archive' | 'spam' | 'trash';
  direction: 'inbound' | 'outbound';
  from_name?: string;
  from_email?: string;
  to_json: string;
  cc_json?: string;
  bcc_json?: string;
  reply_to?: string | null;
  subject: string;
  snippet?: string;
  body_text?: string;
  body_html?: string;
  attachments_json?: string;
  has_attachments?: number;
  is_read: number;
  is_starred: number;
  is_urgent: number;
  assigned_to?: string | null;
  internal_notes?: string | null;
  ai_category?: string | null;
  ai_intent?: string | null;
  ai_sentiment?: string | null;
  ai_summary?: string | null;
  ai_urgency_score?: number | null;
  ai_extracted_json?: string | null;
  contact_id?: number | null;
  campaign_id?: number | null;
  sequence_id?: number | null;
  status: string;
  error_message?: string | null;
  scheduled_at?: string | null;
  timezone?: string | null;
  sent_at?: string | null;
  received_at?: string | null;
  opened_at?: string | null;
  clicked_at?: string | null;
  replied_at?: string | null;
  created_at: string;
}

export interface EmailContact {
  id: number;
  email: string;
  name?: string;
  first_name?: string;
  last_name?: string;
  company?: string;
  phone?: string;
  job_title?: string;
  source?: string;
  lead_status: string;
  lead_score: number;
  tags: string[];
  custom_fields: Record<string, any>;
  consent_status: 'subscribed' | 'unsubscribed' | 'bounced' | 'suppressed' | 'pending';
  last_emailed_at?: string | null;
  last_replied_at?: string | null;
  last_opened_at?: string | null;
  last_clicked_at?: string | null;
  emails_sent_count: number;
  emails_replied_count: number;
  assigned_to?: string | null;
  notes?: string | null;
  created_at: string;
}

export interface EmailTemplate {
  id: number;
  name: string;
  category: string;
  subject?: string;
  preheader?: string;
  body_html: string;
  body_text?: string;
  blocks_json?: string | null;
  brand_config_json?: string | null;
  is_system?: number;
  created_at: string;
}

export interface EmailCampaign {
  id: number;
  name: string;
  campaign_type: string;
  account_id?: string | null;
  account_email?: string;
  account_label?: string;
  template_id?: number | null;
  subject: string;
  preheader?: string;
  body_html: string;
  body_text?: string;
  list_id?: number | null;
  segment_id?: number | null;
  exclude_unsubscribed: number;
  track_opens: number;
  track_clicks: number;
  status: string;
  scheduled_at?: string | null;
  repeat_interval?: string;
  timezone?: string;
  total_recipients: number;
  sent_count: number;
  delivered_count: number;
  failed_count: number;
  open_count: number;
  click_count: number;
  reply_count: number;
  bounce_count: number;
  suppressed_count?: number;
  last_error?: string | null;
  created_at: string;
}

export interface EmailAutomationNode {
  id: string;
  type: string;
  label?: string;
  config?: Record<string, any>;
}

export interface EmailAutomation {
  id: number;
  name: string;
  description?: string;
  trigger_type: string;
  triggerConfig: Record<string, any>;
  nodes: EmailAutomationNode[];
  edges: Array<{ from: string; to: string; branch?: 'true' | 'false'; label?: string }>;
  account_id?: string | null;
  is_active: number;
  run_count: number;
  last_run_at?: string | null;
  created_at: string;
}

export interface EmailSequence {
  id: number;
  name: string;
  sequence_type: string;
  account_id?: string | null;
  description?: string;
  stop_on_reply: number;
  stop_on_converted: number;
  stop_on_unsubscribe: number;
  quiet_hours_start?: string;
  quiet_hours_end?: string;
  timezone?: string;
  max_followups: number;
  is_active: number;
  enrolled_count: number;
  completed_count: number;
  replied_count: number;
  steps: Array<any>;
  enrollments: Array<any>;
  created_at: string;
}

export interface EmailAnalyticsData {
  overview: {
    totalSent: number;
    delivered: number;
    failed: number;
    bounced: number;
    opens: number;
    clicks: number;
    replies: number;
    unsubscribes: number;
    totalContacts: number;
    convertedContacts: number;
    conversionRate: number;
  };
  trackingNotice: string;
  topCampaigns: EmailCampaign[];
  sequenceStats: Array<any>;
  automationStats: Array<any>;
  dailySeries: Array<{ day: string; sent: number; failed: number; opens: number }>;
}

export type MissionStatus =
  | 'SUBMITTED'
  | 'PLANNING'
  | 'PLAN_READY'
  | 'APPROVAL_PENDING'
  | 'EXECUTING'
  | 'VERIFYING'
  | 'COMPLETED'
  | 'PAUSED'
  | 'WAITING_FOR_INPUT'
  | 'FAILED'
  | 'CANCELLED'
  | 'NEEDS_ATTENTION';

export type MissionExecutionMode = 'AUTONOMOUS' | 'APPROVAL_REQUIRED' | 'DRY_RUN' | 'MANUAL';

export interface MissionTaskItem {
  id: string;
  mission_id: string;
  task_key: string;
  title: string;
  description: string;
  task_type: 'tool' | 'ai_synthesis' | 'verification' | 'report';
  tool_id: string | null;
  tool_input: Record<string, any>;
  dependencies: string[];
  parallel_group: string | null;
  priority: number;
  risk_level: string;
  requires_approval: boolean;
  execution_mode: string;
  status: 'PENDING' | 'READY' | 'RUNNING' | 'APPROVAL_REQUIRED' | 'WAITING_FOR_INPUT' | 'COMPLETED' | 'FAILED' | 'SKIPPED' | 'CANCELLED';
  idempotency_key: string;
  tool_execution_id: string | null;
  approval_ref: string | null;
  output_summary: Record<string, any> | null;
  error_message: string | null;
  retry_count: number;
  max_retries: number;
  gateway_status?: string | null;
  gateway_duration_ms?: number | null;
  created_at: string;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface MissionEventItem {
  id: number;
  mission_id: string;
  task_id: string | null;
  event_type: string;
  from_state: string | null;
  to_state: string | null;
  actor_id: string | null;
  message: string;
  metadata_json: Record<string, any>;
  created_at: string;
}

export interface MissionRecord {
  id: string;
  workspace_id: string;
  title: string;
  objective: string;
  status: MissionStatus;
  execution_mode: MissionExecutionMode;
  created_by: string;
  created_by_role: string;
  approved_by?: string | null;
  approved_at?: string | null;
  plan_summary?: { summary?: string; taskCount?: number; replanCount?: number };
  budget_estimate?: Record<string, any>;
  restricted_actions?: Array<{ taskKey: string; toolId: string; riskLevel: string; title: string }>;
  questions?: string[];
  user_answers?: Record<string, any>;
  final_report?: Record<string, any> | null;
  error_message?: string | null;
  priority: number;
  replan_count: number;
  created_at: string;
  updated_at: string;
  started_at?: string | null;
  completed_at?: string | null;
  taskSummary?: {
    total_tasks: number;
    completed_tasks: number;
    approval_tasks: number;
    failed_tasks: number;
  };
}

export interface MissionDetailsResponse {
  mission: MissionRecord;
  tasks: MissionTaskItem[];
  events: MissionEventItem[];
  agentRuns: Array<{
    id: string;
    node_name: string;
    status: string;
    provider?: string;
    model?: string;
    input_tokens: number;
    output_tokens: number;
    estimated_cost_usd: string | number;
    started_at: string;
    completed_at?: string;
  }>;
  latestCheckpoint: {
    id: string;
    node_name: string;
    step_number: number;
    mission_status: string;
    created_at: string;
  } | null;
}

export type CommentAutonomyMode = 'disabled' | 'suggestions_only' | 'approval_required' | 'autonomous';

export interface SocialCommentItem {
  id: string;
  workspace_id: string;
  channel_id: string;
  channel_name?: string;
  channel_username?: string;
  platform: 'instagram' | 'facebook' | 'youtube';
  platform_comment_id: string;
  parent_comment_id?: string | null;
  post_id: string;
  post_title?: string | null;
  post_caption?: string | null;
  author_id?: string | null;
  author_username?: string | null;
  author_name: string;
  comment_text: string;
  commented_at?: string | null;
  status: string;
  duplicate_count?: number;
  intent?: string | null;
  sentiment?: 'positive' | 'neutral' | 'negative' | null;
  language?: string | null;
  confidence?: number | null;
  risk_level?: 'LOW' | 'MEDIUM' | 'HIGH' | null;
  recommended_action?: string | null;
  requires_approval?: boolean;
  escalation_reason?: string | null;
  knowledge_sources?: string[];
  knowledge_gaps?: string[];
  guard_findings?: Record<string, any>;
  draft_id?: string | null;
  draft_text?: string | null;
  edited_text?: string | null;
  final_text?: string | null;
  draft_status?: string | null;
  tool_execution_id?: string | null;
  approval_ref?: string | null;
  provider_reply_id?: string | null;
  verified_at?: string | null;
  failure_reason?: string | null;
  lead_link_id?: string | null;
  crm_table?: string | null;
  crm_record_id?: string | null;
  lead_status?: string | null;
  lead_score?: number | null;
  agent_decision?: string | null;
  agent_reasons?: string[];
  next_attempt_at?: string | null;
  last_error?: string | null;
}

export interface CommentAgentChannelSettings {
  id?: string;
  workspace_id: string;
  channel_id: string;
  autonomy_mode: CommentAutonomyMode;
  confidence_threshold: number;
  max_daily_replies: number;
  reply_cooldown_seconds: number;
  max_comment_age_hours?: number;
  last_synced_at?: string | null;
  last_sync_status?: string | null;
  last_sync_error?: string | null;
  allowed_intents: string[];
  blocked_topics: string[];
  supported_languages: string[];
  brand_voice?: string | null;
  quiet_hours: { enabled: boolean; startHour: number; endHour: number; timezone?: string };
  emergency_paused: boolean;
  escalation_rules: {
    alwaysEscalateRefunds?: boolean;
    alwaysEscalateComplaints?: boolean;
    alwaysEscalateMissingKnowledge?: boolean;
  };
}

export interface CommentEngagementAnalytics {
  totalComments: number;
  publishedReplies: number;
  pendingApprovals: number;
  escalated: number;
  ignored: number;
  failed: number;
  qualifiedLeads: number;
  avgConfidence: number;
  byPlatform: Array<{ platform: string; count: number }>;
  byIntent: Array<{ intent: string; count: number }>;
  bySentiment: Array<{ sentiment: string; count: number }>;
  topKnowledgeGaps: Array<{ gap: string; count: number }>;
  skipped?: number;
  deferred?: number;
  autonomousPublished?: number;
  topSkipReasons?: Array<{ reason: string; count: number }>;
  channelHealth?: Array<{
    channel_id: string;
    platform: string;
    display_name: string | null;
    autonomy_mode: CommentAutonomyMode;
    emergency_paused: boolean;
    last_synced_at: string | null;
    last_sync_status: string | null;
    last_sync_error: string | null;
    last_sync_stats: Record<string, number>;
  }>;
}

export interface PlatformCommentCapability {
  platform: string;
  provider: string;
  monitoring: boolean;
  publicReply: boolean;
  privateDm: boolean;
  monitoringReason?: string | null;
  publicReplyReason?: string | null;
  privateDmReason?: string | null;
}

export type CommentAutomationRuleType = 'link_automation' | 'ai_reply';
export type CommentDeliveryMode = 'public_reply' | 'private_dm' | 'dm_with_public_fallback';

export interface CommentAutomationRule {
  id: string;
  workspace_id: string;
  name: string;
  enabled: boolean;
  rule_type: CommentAutomationRuleType;
  channel_ids: string[];
  post_scope: 'all' | 'specific';
  post_ids: string[];
  trigger_phrases: string[];
  trigger_intents: string[];
  destination_url?: string | null;
  reply_template?: string | null;
  delivery_mode: CommentDeliveryMode;
  autonomy_mode: 'approval_required' | 'autonomous';
  knowledge_source_ids: string[];
  match_count: number;
  last_triggered_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CommentAutomationTestResult {
  success: boolean;
  dryRun: boolean;
  analysis: {
    intent: string;
    sentiment: string;
    language: string;
    confidence: number;
    knowledge_gaps: string[];
  };
  matchedRule: {
    id: string;
    name: string;
    rule_type: string;
    matchReason?: string | null;
    destination_url?: string | null;
  } | null;
  replyText: string;
  knowledgeSources: Array<{ id: string; title: string; category: string }>;
  delivery: {
    deliveryChannel: string;
    fallbackUsed: boolean;
    supported: boolean;
    unsupportedReason?: string | null;
    capabilities: PlatformCommentCapability;
  };
  policy: {
    decision: string;
    recommendedAction: string;
    requiresApproval: boolean;
    riskLevel: string;
    reasons: string[];
  };
  guards?: Record<string, any>;
}

export interface CommandCentreAnalytics {
  success: boolean;
  range: '7d' | '30d' | '90d';
  granularity: 'daily' | 'weekly' | 'monthly';
  platform: 'all' | 'youtube' | 'instagram' | 'facebook' | 'telegram';
  kpis: {
    connectedAccounts: {
      total: number;
      active: number;
      needsReauth: number;
      byPlatform: Record<string, number>;
    };
    postsPublished: {
      value: number;
      previous: number;
      changePct: number | null;
    };
    postsScheduled: {
      value: number;
      nextScheduledAt: string | null;
    };
    failedTasks: {
      value: number;
      previous: number;
      changePct: number | null;
    };
    engagement: {
      available: boolean;
      totalInteractions: number;
      previousInteractions: number;
      changePct: number | null;
      youtubeChannelViews: number | null;
      commentsCount: number;
      repliedCommentsCount: number;
      messagesCount: number;
      likesAvailable: boolean;
      sharesAvailable: boolean;
      viewsAvailable: boolean;
    };
  };
  publishingPerformance: Array<{
    bucket: string;
    label: string;
    total: number;
    published: number;
    failed: number;
    pending: number;
    youtube: number;
    instagram: number;
    facebook: number;
    telegram: number;
  }>;
  platformDistribution: Array<{
    platform: string;
    label: string;
    postsCount: number;
    publishedCount: number;
    channelsCount: number;
    pct: number;
  }>;
  engagementOverview: {
    series: Array<{
      bucket: string;
      label: string;
      comments: number;
      replies: number;
      messages: number;
      views: number | null;
      likes: number | null;
      shares: number | null;
    }>;
    availability: Record<
      'views' | 'likes' | 'comments' | 'shares' | 'messages',
      { available: boolean; total: number | null; note: string }
    >;
  };
  publishingHealth: {
    published: number;
    failed: number;
    pending: number;
    total: number;
  };
  weeklyActivity: Array<{
    dayIndex: number;
    day: string;
    published: number;
    scheduled: number;
    failed: number;
    total: number;
  }>;
  aiCommandCentre: {
    activeAgents: Array<{
      id: string;
      name: string;
      status: string;
      activeCount: number;
      metricLabel: string;
      route: string;
    }>;
    automationStats: {
      total: number;
      success: number;
      failed: number;
      successRate: number | null;
    };
    recentExecutions: Array<{
      id: number;
      rule_name: string | null;
      platform: string;
      trigger_type: string;
      status: string;
      action_taken: string | null;
      error_details: string | null;
      execution_time_ms: number;
      created_at: string;
    }>;
    recentCommentReplies: Array<{
      id: string;
      platform: string;
      author_name: string;
      text: string;
      reply_text: string | null;
      published_at: string | null;
      created_at: string;
    }>;
    knowledgeSummary: {
      total: number;
      ready: number;
      processing: number;
      failed: number;
      recentSources: Array<{
        id: string;
        source_name: string;
        source_type: string;
        ingestion_status: string;
        updated_at: string;
      }>;
    };
    latestErrors: Array<{
      id: string;
      source: string;
      platform: string;
      title: string;
      message: string;
      timestamp: string;
      route: string;
    }>;
  };
  platformComparison: Array<{
    platform: string;
    label: string;
    connectedAccounts: number;
    accountNames: string[];
    publishedPosts: number;
    failedPosts: number;
    pendingPosts: number;
    engagementMetricLabel: string;
    engagementValue: number | null;
    commentsCount: number;
    messagesCount: number;
    leadsCount: number;
    recentPost: {
      id: number;
      title: string | null;
      content: string;
      published_at: string | null;
      scheduled_at: string;
      published_url: string | null;
    } | null;
    availabilityNote: string | null;
  }>;
  recentTimeline: Array<{
    id: string;
    kind: 'post_published' | 'post_failed' | 'post_scheduled' | 'automation' | 'ai_reply';
    postId?: number;
    platform: string;
    accountName: string;
    title: string;
    detail: string;
    status: string;
    publishedUrl?: string | null;
    timestamp: string;
  }>;
}
