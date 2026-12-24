export type IntegrationGuideId =
  | 'backend'
  | 'youtube'
  | 'instagram_meta'
  | 'instagram_uplika'
  | 'facebook_uplika'
  | 'telegram'
  | 'whatsapp'
  | 'gmail_email'
  | 'outlook_email'
  | 'smtp_imap'
  | 'gemini'
  | 'openai'
  | 'vapi'
  | 'retell'
  | 'omnidimension';

export interface GuideCopyItem {
  label: string;
  /** Either a static value or a key resolved dynamically against IntegrationUrls */
  value?: string;
  dynamicUrlKey?:
    | 'baseOrigin'
    | 'youtubeRedirectUri'
    | 'instagramRedirectUri'
    | 'gmailRedirectUri'
    | 'outlookRedirectUri'
    | 'instagramWebhookUrl'
    | 'whatsappWebhookUrl'
    | 'vapiWebhookUrl'
    | 'retellWebhookUrl'
    | 'omnidimensionWebhookUrl';
  hint?: string;
}

export interface GuideStep {
  id: string;
  phase: string;
  title: string;
  summary: string;
  bullets: string[];
  copyItems?: GuideCopyItem[];
  targetFields?: string[];
  verificationNote?: string;
}

export interface GuideTroubleshootingItem {
  issue: string;
  fix: string;
}

export interface GuideVideoTutorial {
  title: string;
  url: string;
  buttonLabel: string;
}

export interface IntegrationGuide {
  id: IntegrationGuideId;
  name: string;
  shortLabel: string;
  tagline: string;
  category: 'Infrastructure' | 'Social Platforms' | 'Messaging' | 'AI Engines' | 'Voice AI Telephony';
  badge: string;
  accentBg: string;
  accentText: string;
  dashboardUrl: string;
  dashboardLabel: string;
  docsUrl: string;
  docsLabel: string;
  permissions?: string[];
  steps: GuideStep[];
  videoTutorial?: GuideVideoTutorial;
  troubleshooting: GuideTroubleshootingItem[];
  testButtonLabel: string;
}

export const INTEGRATION_GUIDES: Record<IntegrationGuideId, IntegrationGuide> = {
  backend: {
    id: 'backend',
    name: 'Backend Server & API Proxy',
    shortLabel: 'Backend',
    tagline: 'Connect your React UI to the Express + SQLite backend server.',
    category: 'Infrastructure',
    badge: 'Express + SQLite',
    accentBg: 'bg-sky-50',
    accentText: 'text-sky-700',
    dashboardUrl: 'https://dashboard.render.com/',
    dashboardLabel: 'Render Dashboard',
    docsUrl: 'https://render.com/docs/web-services',
    docsLabel: 'Render Docs',
    steps: [
      {
        id: 'backend_1',
        phase: 'Step 1 — Host or Start Server',
        title: 'Run the backend locally or deploy to Render',
        summary: 'SocialManager stores credentials, leads, and cron schedules inside the Node.js backend.',
        bullets: [
          'Locally, run `npm run dev:server` to serve the API on port 5000.',
          'In production, deploy the repository as a Render Web Service using `node server/index.js`.'
        ]
      },
      {
        id: 'backend_2',
        phase: 'Step 2 — Connect Endpoint',
        title: 'Configure Custom Backend URL (Optional)',
        summary: 'If hosting the frontend separately, point it to your live backend origin.',
        bullets: [
          'Netlify automatically proxies `/api/*` via `_redirects` to the configured production backend.',
          'To override it for your browser, paste your HTTPS backend URL into Custom Backend Endpoint URL and click Save & Reload.'
        ],
        copyItems: [
          { label: 'Active Resolved Backend Origin', dynamicUrlKey: 'baseOrigin' }
        ],
        targetFields: ['Custom Backend Endpoint URL']
      },
      {
        id: 'backend_3',
        phase: 'Step 3 — Test',
        title: 'Verify live API & database health',
        summary: 'Run Test Connection below to confirm `/api/settings/test-integration` responds cleanly.',
        bullets: [
          'If Render free tier was sleeping, the first check may take 15–30 seconds to wake up.'
        ]
      }
    ],
    troubleshooting: [
      {
        issue: 'Unexpected token `<`, `<!DOCTYPE` is not valid JSON',
        fix: 'API requests are hitting the frontend SPA fallback instead of Express. Ensure Netlify `_redirects` proxies `/api/*` or enter your Render URL in Custom Backend Endpoint URL.'
      },
      {
        issue: 'Credentials reset after Render sleep',
        fix: 'Free Render containers reset ephemeral disk on spin-down. Save persistent API keys in Render -> Environment Variables.'
      }
    ],
    testButtonLabel: 'Test Backend Health'
  },

  youtube: {
    id: 'youtube',
    name: 'Google Cloud & YouTube Data API v3',
    shortLabel: 'YouTube',
    tagline: 'Enable OAuth 2.0 to read comments, reply, and upload YouTube videos.',
    category: 'Social Platforms',
    badge: 'OAuth 2.0',
    accentBg: 'bg-rose-50',
    accentText: 'text-rose-700',
    dashboardUrl: 'https://console.cloud.google.com/apis/credentials',
    dashboardLabel: 'Google Cloud Console',
    docsUrl: 'https://developers.google.com/youtube/data/guides/authentication',
    docsLabel: 'YouTube Auth Docs',
    permissions: [
      'youtube.readonly',
      'youtube.force-ssl',
      'youtube.upload',
      'userinfo.profile'
    ],
    steps: [
      {
        id: 'yt_1',
        phase: 'Step 1 — Create App',
        title: 'Create project & enable YouTube Data API v3',
        summary: 'Register an application inside Google Cloud Console.',
        bullets: [
          'Open Google Cloud Console and select or create a project.',
          'Open API Library, search for "YouTube Data API v3", and click Enable.',
          'Configure the OAuth consent screen (Google Auth Platform) and add your Google account as a Test User while in Testing status.'
        ],
        verificationNote: 'Exact inside-console button labels for Consent Screen / Audience require Google sign-in and may vary slightly across Google Auth Platform rollouts.'
      },
      {
        id: 'yt_2',
        phase: 'Step 2 — Get Credentials',
        title: 'Create Web Application OAuth Client & set Redirect URI',
        summary: 'Generate a Client ID and Client Secret for server-side OAuth.',
        bullets: [
          'Open Clients / Credentials -> Create Client (or Create credentials -> OAuth client ID).',
          'Select Application type: "Web application".',
          'Under Authorized redirect URIs, click Add URI and paste the exact SocialManager callback URL below.',
          'Click Create and copy both the Client ID and Client Secret (Client Secret is only shown at creation/download).'
        ],
        copyItems: [
          {
            label: 'Authorized Redirect URI (Add to Google Cloud)',
            dynamicUrlKey: 'youtubeRedirectUri',
            hint: 'Must match protocol, domain, and path without trailing slash.'
          }
        ]
      },
      {
        id: 'yt_3',
        phase: 'Step 3 — Permissions',
        title: 'Confirm YouTube OAuth scopes',
        summary: 'SocialManager automatically requests these official scopes during login.',
        bullets: [
          'Read channel & comments (`youtube.readonly`), post/reply to comments (`youtube.force-ssl`), upload scheduled videos (`youtube.upload`), and profile (`userinfo.profile`).'
        ]
      },
      {
        id: 'yt_4',
        phase: 'Step 4 — Connect SocialManager',
        title: 'Save credentials & authorize your channel',
        summary: 'Store your OAuth client in Settings, then sign in via Connected Accounts.',
        bullets: [
          'Paste Client ID into `Google Client ID` and Client Secret into `Google Client Secret` in Settings -> API Keys & Proxy, then click Save Configuration.',
          'Go to Connected Accounts -> click Connect YouTube -> Authorize & Connect and complete Google sign-in.'
        ],
        targetFields: ['Google Client ID', 'Google Client Secret']
      },
      {
        id: 'yt_5',
        phase: 'Step 5 — Test',
        title: 'Verify active YouTube API access',
        summary: 'Run Test Connection to check credentials and verify the authorized YouTube channel.',
        bullets: [
          'After completing OAuth in Connected Accounts, Test Connection queries YouTube Data API v3 for your active channel.'
        ]
      }
    ],
    videoTutorial: {
      title: "🎥 Don't understand the instructions? Watch the YouTube setup video",
      url: 'https://drive.google.com/file/d/18EzyaF871O6CdN3BUSDHhpHo-T0dUZvv/view?usp=sharing',
      buttonLabel: 'Watch Video Tutorial'
    },
    troubleshooting: [
      {
        issue: 'redirect_uri_mismatch',
        fix: 'Copy the exact Authorized Redirect URI shown above into Google Cloud Console -> Authorized redirect URIs with zero extra spaces or trailing slashes.'
      },
      {
        issue: 'Access blocked: App has not completed Google verification',
        fix: 'Add your YouTube Google account email under OAuth Consent Screen / Audience -> Test Users while your app is in Testing mode.'
      }
    ],
    testButtonLabel: 'Test YouTube Connection'
  },

  instagram_meta: {
    id: 'instagram_meta',
    name: 'Meta App (Instagram Graph API)',
    shortLabel: 'Instagram (Meta)',
    tagline: 'Official Facebook Login OAuth flow for Instagram Business & Creator accounts.',
    category: 'Social Platforms',
    badge: 'Meta OAuth',
    accentBg: 'bg-pink-50',
    accentText: 'text-pink-700',
    dashboardUrl: 'https://developers.facebook.com/apps',
    dashboardLabel: 'Meta App Dashboard',
    docsUrl: 'https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-facebook-login/get-started',
    docsLabel: 'Instagram Graph Docs',
    permissions: [
      'instagram_basic',
      'instagram_manage_comments',
      'instagram_content_publish',
      'pages_show_list',
      'pages_read_engagement'
    ],
    steps: [
      {
        id: 'ig_meta_1',
        phase: 'Step 1 — Create App',
        title: 'Create a Meta Business App & link Instagram',
        summary: 'Meta requires an Instagram Professional (Business or Creator) account linked to a Facebook Page.',
        bullets: [
          'Convert your Instagram account to Business or Creator and link it to a Facebook Page you manage.',
          'Open Meta App Dashboard -> Create App and add the products "Facebook Login for Business" and "Instagram (API setup with Facebook login)".'
        ]
      },
      {
        id: 'ig_meta_2',
        phase: 'Step 2 — Get Credentials',
        title: 'Copy App ID, App Secret & set Redirect URI',
        summary: 'Retrieve your app keys and whitelist SocialManager’s OAuth callback.',
        bullets: [
          'Open App Settings -> Basic in Meta App Dashboard and copy App ID and App Secret.',
          'Go to Facebook Login for Business -> Settings -> Client OAuth Settings -> Valid OAuth Redirect URIs and paste the callback URI below.'
        ],
        copyItems: [
          {
            label: 'Valid OAuth Redirect URI',
            dynamicUrlKey: 'instagramRedirectUri'
          },
          {
            label: 'Inbound Instagram Webhook URL (Optional for live DM events)',
            dynamicUrlKey: 'instagramWebhookUrl'
          }
        ],
        verificationNote: 'Exact App Settings > Basic field layout is inside the logged-in Meta Developer portal.'
      },
      {
        id: 'ig_meta_3',
        phase: 'Step 3 — Permissions',
        title: 'Enable required Instagram & Page scopes',
        summary: 'SocialManager requests Facebook Login scopes to access your linked Instagram Professional profile.',
        bullets: [
          'Ensure `instagram_basic`, `pages_show_list`, `instagram_manage_comments`, `instagram_content_publish`, and `pages_read_engagement` are permitted for your role or approved in App Review.'
        ]
      },
      {
        id: 'ig_meta_4',
        phase: 'Step 4 — Connect SocialManager',
        title: 'Save Meta App keys in Settings',
        summary: 'Store App ID & Secret in SocialManager and authenticate via `/api/auth/instagram`.',
        bullets: [
          'Enter `Meta App ID` and `Meta App Secret` in Settings -> API Keys & Proxy and click Save Configuration.'
        ],
        targetFields: ['Meta App ID', 'Meta App Secret']
      },
      {
        id: 'ig_meta_5',
        phase: 'Step 5 — Test',
        title: 'Verify Meta App credentials',
        summary: 'Click Test Connection to validate your App ID & App Secret directly against Graph API v21.0.',
        bullets: [
          'Note: Validating App ID/Secret confirms app credentials; user publishing also requires a Business/Creator account linked to a Facebook Page.'
        ]
      }
    ],
    troubleshooting: [
      {
        issue: 'No Instagram Business/Creator account found',
        fix: 'Ensure your Instagram profile is switched to Professional (Business or Creator) and explicitly linked inside your Facebook Page -> Linked Accounts.'
      },
      {
        issue: 'Error validating verification code',
        fix: 'The Valid OAuth Redirect URI in Meta Client OAuth Settings must exactly match your active backend URL shown above.'
      }
    ],
    testButtonLabel: 'Test Meta App Keys'
  },

  instagram_uplika: {
    id: 'instagram_uplika',
    name: 'Instagram via Uplika / MCP',
    shortLabel: 'Uplika MCP',
    tagline: 'Connect Instagram through Uplika REST/MCP without setting up a Meta Developer App.',
    category: 'Social Platforms',
    badge: 'MCP / API Key',
    accentBg: 'bg-purple-50',
    accentText: 'text-purple-700',
    dashboardUrl: 'https://uplika.com/dashboard',
    dashboardLabel: 'Uplika Dashboard',
    docsUrl: 'https://uplika.com/en/docs/quickstart',
    docsLabel: 'Uplika Docs',
    steps: [
      {
        id: 'up_1',
        phase: 'Step 1 — Create Account',
        title: 'Sign in to Uplika and connect a channel',
        summary: 'Link your social profile inside Uplika Connections.',
        bullets: [
          'Open Uplika Dashboard -> Connections (`uplika.com/en/dashboard/connections`) and complete OAuth for your channel.',
          'Note: Uplika docs (`/en/docs/connect`) show platform rollout status evolving (some networks may show "coming" while rollout completes).'
        ],
        verificationNote: 'Logged-in Uplika dashboard screens could not be inspected without an account; verify Instagram availability inside your Uplika Connections page.'
      },
      {
        id: 'up_2',
        phase: 'Step 2 — Get Credentials',
        title: 'Create an Uplika API Key (`sk_...`)',
        summary: 'Generate a REST Bearer token for server-to-server publishing.',
        bullets: [
          'In Uplika Dashboard -> API Keys, create a new API Key (starts with `sk_...`) and copy it immediately (shown once).',
          'SocialManager uses `https://api.uplika.com/mcp` as the default MCP URL and `https://api.uplika.com/v1` for media & post dispatch.'
        ],
        copyItems: [
          { label: 'Default Uplika MCP URL', value: 'https://api.uplika.com/mcp' }
        ]
      },
      {
        id: 'up_3',
        phase: 'Step 3 — Connect SocialManager',
        title: 'Paste key in Settings or Connected Accounts',
        summary: 'Link the Instagram channel inside SocialManager.',
        bullets: [
          'Go to Connected Accounts -> Connect Instagram -> paste your Uplika API Key (`sk_...`) and click Connect Instagram.',
          'Optionally save it in Settings -> Instagram via Uplika / MCP (`Uplika API Key / Token` and `Uplika MCP URL`).'
        ],
        targetFields: ['Uplika API Key / Token', 'Uplika MCP URL']
      },
      {
        id: 'up_4',
        phase: 'Step 4 — Test',
        title: 'Verify Uplika account discovery',
        summary: 'Run Test Connection to query Uplika for your active Instagram candidate account.',
        bullets: []
      }
    ],
    troubleshooting: [
      {
        issue: 'No connected Instagram account found in your Uplika workspace',
        fix: 'Ensure you finished linking an Instagram profile inside Uplika Dashboard -> Connections and that your API key belongs to that same workspace.'
      }
    ],
    testButtonLabel: 'Test Uplika Connection'
  },

  facebook_uplika: {
    id: 'facebook_uplika',
    name: 'Facebook Page',
    shortLabel: 'Facebook Page',
    tagline: 'Post, schedule and answer comments on your Facebook Page through Uplika, without a Meta Developer App.',
    category: 'Social Platforms',
    badge: 'API Key',
    accentBg: 'bg-blue-50',
    accentText: 'text-blue-700',
    dashboardUrl: 'https://uplika.com/en/dashboard/connections',
    dashboardLabel: 'Uplika Connections',
    docsUrl: 'https://uplika.com/en/docs/quickstart',
    docsLabel: 'Uplika Docs',
    steps: [
      {
        id: 'fb_1',
        phase: 'Step 1 — Link the Page',
        title: 'Connect your Facebook Page in Uplika',
        summary: 'Only Pages work. Facebook does not let apps post to personal profiles or groups.',
        bullets: [
          'Open Uplika -> Connections, choose Facebook and allow every permission it asks for, including comments.',
          'Use the same Uplika workspace as your API key.'
        ]
      },
      {
        id: 'fb_2',
        phase: 'Step 2 — Connect SocialManager',
        title: 'Add the Page in Connected Accounts',
        summary: 'The Uplika API key saved in Settings is used automatically.',
        bullets: [
          'Go to Connected Accounts -> Add Facebook -> Connect Facebook. Paste a key only if none is saved yet.',
          'Alternative: Facebook Login with your own Meta app. Save the Meta App ID and Secret in Settings and add `/api/auth/facebook/callback` on your SocialManager address as a valid redirect URI in the Meta app.'
        ],
        targetFields: ['Uplika API Key / Token']
      },
      {
        id: 'fb_3',
        phase: 'Step 3 — Comments',
        title: 'Choose how comments are answered',
        summary: 'Comment replies stay off until you turn them on for the Page.',
        bullets: [
          'Open the AI comment agent, pick the Facebook Page, and choose suggestions, approval or autonomous mode.',
          'Replies are public. Private messages from comments are not available through Uplika.'
        ]
      }
    ],
    troubleshooting: [
      {
        issue: 'No Facebook Page is connected in your Uplika workspace',
        fix: 'Finish linking the Page in Uplika -> Connections and check that the API key belongs to that workspace.'
      },
      {
        issue: 'A post shows as "unknown"',
        fix: 'Facebook may have published it although no confirmation arrived. Look at the Page before posting it again.'
      }
    ],
    testButtonLabel: 'Test Facebook Page'
  },

  telegram: {
    id: 'telegram',
    name: 'Telegram Bot (@BotFather)',
    shortLabel: 'Telegram',
    tagline: 'Free Telegram Bot API setup for channel broadcasting and automated DM/group replies.',
    category: 'Messaging',
    badge: 'BotFather Token',
    accentBg: 'bg-sky-50',
    accentText: 'text-sky-700',
    dashboardUrl: 'https://t.me/BotFather',
    dashboardLabel: 'Open @BotFather',
    docsUrl: 'https://core.telegram.org/bots/tutorial',
    docsLabel: 'Telegram Bot Docs',
    permissions: [
      'Channel Administrator',
      'Post Messages'
    ],
    steps: [
      {
        id: 'tg_1',
        phase: 'Step 1 — Create Bot',
        title: 'Create your bot with verified @BotFather',
        summary: 'Generate a free Telegram bot in under 60 seconds inside Telegram.',
        bullets: [
          'Open Telegram, search `@BotFather` (verify the blue checkmark), and send `/newbot`.',
          'Enter a display name (e.g. `SocialManager Alerts`) and a unique username ending in `bot` (e.g. `my_brand_bot`).'
        ],
        copyItems: [
          { label: 'BotFather Command', value: '/newbot' }
        ]
      },
      {
        id: 'tg_2',
        phase: 'Step 2 — Get Token',
        title: 'Copy the HTTP API Token',
        summary: 'BotFather outputs a token formatted as `<bot_id>:<secret>`.',
        bullets: [
          'Copy the HTTP API Token shown by @BotFather (example: `4839574812:AAFD...`). Keep it secret.'
        ]
      },
      {
        id: 'tg_3',
        phase: 'Step 3 — Channel Permissions',
        title: 'Add bot as Channel Administrator & find Chat ID',
        summary: 'Bots require admin permission to publish into Telegram channels.',
        bullets: [
          'Open your target Telegram Channel -> Info/Settings -> Administrators -> Add Admin, search your `@botusername`, and enable "Post Messages".',
          'Use `@yourpublicchannel` or the numeric channel ID starting with `-100` (check via `https://api.telegram.org/bot<TOKEN>/getUpdates` after posting a message).'
        ],
        verificationNote: 'Exact mobile/desktop Telegram menu wording for Add Admin depends on your Telegram app version.'
      },
      {
        id: 'tg_4',
        phase: 'Step 4 — Connect & Test',
        title: 'Connect bot in Connected Accounts or Telegram view',
        summary: 'Paste your Bot Token and Channel ID, then verify.',
        bullets: [
          'Open Connected Accounts -> Connect Telegram (or Telegram -> Settings), paste `Telegram Bot API Token` and `Target Channel ID`, and save.',
          'Click Test Connection below to verify `getMe` and channel permissions live.'
        ],
        targetFields: ['Telegram Bot API Token', 'Target Channel / Chat ID']
      }
    ],
    videoTutorial: {
      title: "🎥 Don't understand the instructions? Watch the Telegram setup video",
      url: 'https://drive.google.com/file/d/14AYFxEUl0xfIqBsuHS8FbYp__qxHjbXr/view?usp=sharing',
      buttonLabel: 'Watch Video Tutorial'
    },
    troubleshooting: [
      {
        issue: '403 Forbidden: bot is not a member of the channel chat / need administrator rights',
        fix: 'Add the bot to your Telegram channel as an Administrator with "Post Messages" enabled.'
      },
      {
        issue: '400 Bad Request: chat not found',
        fix: 'Ensure private channel IDs include the `-100` prefix (e.g. `-1001234567890`) or public channels use `@channelusername`.'
      }
    ],
    testButtonLabel: 'Test Telegram Bot'
  },

  whatsapp: {
    id: 'whatsapp',
    name: 'WhatsApp Business (Official Meta Cloud API)',
    shortLabel: 'WhatsApp',
    tagline: 'Connect verified Meta Business numbers directly via the official WhatsApp Cloud API with end-to-end webhook reliability.',
    category: 'Messaging',
    badge: 'Meta Cloud API',
    accentBg: 'bg-emerald-50',
    accentText: 'text-emerald-700',
    dashboardUrl: 'https://developers.facebook.com/apps',
    dashboardLabel: 'Meta Developers Portal',
    docsUrl: 'https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started',
    docsLabel: 'WhatsApp Cloud Docs',
    permissions: [
      'whatsapp_business_messaging',
      'whatsapp_business_management',
      'business_management'
    ],
    steps: [
      {
        id: 'wa_1',
        phase: 'Step 1 — Create a Meta App',
        title: 'Create Business App & Copy Meta App ID + App Secret',
        summary: 'SocialManager requires official Meta Business Cloud API credentials (unofficial QR pairing is not used).',
        bullets: [
          'Open Meta App Dashboard -> Create App -> select "Connect with customers through WhatsApp" -> link your Meta Business Portfolio.',
          'Under App Settings -> Basic, copy your Meta App ID and Meta App Secret (used for HMAC webhook signature verification).'
        ]
      },
      {
        id: 'wa_2',
        phase: 'Step 2 — Get Cloud API Credentials',
        title: 'Copy WABA ID, Phone Number ID & Generate Permanent Token',
        summary: 'Meta’s API Setup test token expires in 24 hours; generate a System User Permanent Token for production.',
        bullets: [
          'In Meta App -> WhatsApp -> API Setup, copy your Phone Number ID and WhatsApp Business Account ID (WABA ID).',
          'Open Meta Business Settings (business.facebook.com/settings) -> Users -> System Users -> Add -> Assign Assets (App + WhatsApp Account with Full Control) -> Generate Token with `whatsapp_business_messaging`, `whatsapp_business_management`, and `business_management`.'
        ]
      },
      {
        id: 'wa_3',
        phase: 'Step 3 — Webhook Configuration',
        title: 'Configure Inbound Webhook & Verify Token',
        summary: 'Receive real-time student and lead messages and delivery receipts inside SocialManager.',
        bullets: [
          'Copy the Webhook Callback URL and your Webhook Verify Token from Settings -> Integrations -> WhatsApp Business.',
          'In Meta App -> WhatsApp -> Configuration -> Webhook -> Edit, paste both values, click Verify and Save, and subscribe to the `messages` field.'
        ],
        copyItems: [
          { label: 'WhatsApp Inbound Webhook URL', dynamicUrlKey: 'whatsappWebhookUrl' },
          { label: 'Default Verify Token (unless customized)', value: 'social_manager_wa_token' }
        ]
      },
      {
        id: 'wa_4',
        phase: 'Step 4 — Save, Test & Verify',
        title: 'Configure in Settings -> WhatsApp Business',
        summary: 'Save credentials once in Main Settings to connect across Connected Accounts and WhatsApp Inbox.',
        bullets: [
          'Open Settings -> Integrations -> WhatsApp Business, paste your Meta App ID, App Secret, WABA ID, Phone Number ID, Permanent Access Token, and Verify Token.',
          'Click Save Configuration, Test Credentials, and Verify Webhook to confirm healthy status.'
        ],
        targetFields: ['Meta App ID', 'Meta App Secret', 'WABA ID', 'Phone Number ID', 'Permanent Access Token']
      }
    ],
    troubleshooting: [
      {
        issue: '401 OAuthException / Session has expired',
        fix: 'You used the 24-hour temporary test token from API Setup. Generate a permanent System User token in Meta Business Settings.'
      },
      {
        issue: 'Webhook verification failed (403)',
        fix: 'Make sure the Verify Token configured in Meta matches the Verify Token saved for your number in Settings -> WhatsApp Business and your backend is reachable over HTTPS.'
      }
    ],
    testButtonLabel: 'Test WhatsApp Connection'
  },

  gemini: {
    id: 'gemini',
    name: 'Google Gemini AI (BYOK)',
    shortLabel: 'Gemini AI',
    tagline: 'Powers AI comment polishing, Copilot, WhatsApp/Instagram Q&A, and DM replies.',
    category: 'AI Engines',
    badge: 'Free Tier BYOK',
    accentBg: 'bg-purple-50',
    accentText: 'text-purple-700',
    dashboardUrl: 'https://aistudio.google.com/api-keys',
    dashboardLabel: 'Google AI Studio',
    docsUrl: 'https://aistudio.google.com/docs/api-key',
    docsLabel: 'Gemini API Key Docs',
    steps: [
      {
        id: 'gem_1',
        phase: 'Step 1 — Open Google AI Studio',
        title: 'Sign in and open API Keys in Google AI Studio',
        summary: 'Google AI Studio provides free-tier Gemini API keys in a few clicks.',
        bullets: [
          'Open `aistudio.google.com/api-keys` and sign in with your Google account.',
          'New users automatically receive a default Google Cloud project; existing Cloud users can import projects via Dashboard -> Projects -> Import projects.'
        ]
      },
      {
        id: 'gem_2',
        phase: 'Step 2 — Generate Key',
        title: 'Create and copy your Gemini API Key',
        summary: 'Generate a new API key (`AIzaSy...`) restricted to Generative Language API.',
        bullets: [
          'Click Create API Key, select a Google Cloud project, and copy the generated key.',
          'Authorization/auth keys are restricted to the Gemini (Generative Language) API by default.'
        ],
        verificationNote: 'Exact in-console Create API Key modal buttons require Google sign-in.'
      },
      {
        id: 'gem_3',
        phase: 'Step 3 — Connect & Test',
        title: 'Save key in Settings and verify',
        summary: 'SocialManager automatically prioritizes Gemini when configured.',
        bullets: [
          'Paste the key into `Google Gemini API Key` under Settings -> AI Rephrasing Engine and click Save Configuration.',
          'Click Test Connection below to list accessible Gemini models live.'
        ],
        targetFields: ['Google Gemini API Key']
      }
    ],
    troubleshooting: [
      {
        issue: '400 / 403 API key not valid',
        fix: 'Ensure there are no leading/trailing spaces and that the Generative Language API is enabled on the associated Google Cloud project.'
      }
    ],
    testButtonLabel: 'Test Gemini API Key'
  },

  openai: {
    id: 'openai',
    name: 'OpenAI / Groq Compatible AI',
    shortLabel: 'OpenAI / Groq',
    tagline: 'Optional fallback or primary LLM engine using any OpenAI-compatible chat completions endpoint.',
    category: 'AI Engines',
    badge: 'OpenAI / Groq',
    accentBg: 'bg-indigo-50',
    accentText: 'text-indigo-700',
    dashboardUrl: 'https://platform.openai.com/settings/organization/api-keys',
    dashboardLabel: 'OpenAI API Keys',
    docsUrl: 'https://developers.openai.com/api/reference/overview#authentication',
    docsLabel: 'OpenAI Auth Docs',
    steps: [
      {
        id: 'oai_1',
        phase: 'Step 1 — Create Key',
        title: 'Generate a secret key on OpenAI (or Groq)',
        summary: 'Obtain a Bearer API key (`sk-...` for OpenAI or `gsk_...` for Groq).',
        bullets: [
          'For OpenAI: open `platform.openai.com/settings/organization/api-keys` -> Create new secret key and copy it immediately.',
          'For Groq (free/fast compatible option): open `console.groq.com/keys`, create a `gsk_...` key, and configure `AI_BASE_URL=https://api.groq.com/openai/v1` + `AI_MODEL` on the backend.'
        ],
        copyItems: [
          { label: 'Default OpenAI Base URL', value: 'https://api.openai.com/v1' },
          { label: 'Groq OpenAI-Compatible Base URL', value: 'https://api.groq.com/openai/v1' }
        ]
      },
      {
        id: 'oai_2',
        phase: 'Step 2 — Connect & Test',
        title: 'Save key in Settings and test `/models`',
        summary: 'Verify authentication directly against your configured base URL.',
        bullets: [
          'Paste your key into `Or OpenAI / Groq Compatible API Key` in Settings -> AI Rephrasing Engine and click Save Configuration.'
        ],
        targetFields: ['Or OpenAI / Groq Compatible API Key']
      }
    ],
    troubleshooting: [
      {
        issue: '401 Incorrect API key provided',
        fix: 'Confirm `AI_BASE_URL` matches your key provider (`api.openai.com/v1` for `sk-` keys, or `api.groq.com/openai/v1` for `gsk_` keys).'
      }
    ],
    testButtonLabel: 'Test OpenAI / Groq Key'
  },

  vapi: {
    id: 'vapi',
    name: 'Vapi AI Voice Calling',
    shortLabel: 'Vapi',
    tagline: 'Real-time outbound AI telecalling with Vapi Assistants and imported telephony numbers.',
    category: 'Voice AI Telephony',
    badge: 'Voice AI',
    accentBg: 'bg-emerald-50',
    accentText: 'text-emerald-700',
    dashboardUrl: 'https://dashboard.vapi.ai/',
    dashboardLabel: 'Vapi Dashboard',
    docsUrl: 'https://docs.vapi.ai/calls/outbound-calling',
    docsLabel: 'Vapi Outbound Docs',
    steps: [
      {
        id: 'vapi_1',
        phase: 'Step 1 — Create Account & Assistant',
        title: 'Create or select an Assistant in Vapi',
        summary: 'Prepare the voice assistant profile that will speak on outbound calls.',
        bullets: [
          'Sign in to `dashboard.vapi.ai` -> Assistants -> Create Assistant (or pick an existing one) and copy its Assistant ID.'
        ]
      },
      {
        id: 'vapi_2',
        phase: 'Step 2 — Get Private API Key & Phone Number ID',
        title: 'Copy Private API Key & imported Phone Number ID',
        summary: 'Server-side outbound calls require a Private Key and a non-free imported phone number.',
        bullets: [
          'Open Dashboard -> API Keys -> Private API Keys -> Add Key -> copy your Private API Key (never use a Public key here).',
          'Open Dashboard -> Phone Numbers -> import a Twilio, Telnyx, or DIDWW number and copy its Phone Number ID.',
          'Important: Vapi docs explicitly state you cannot place outbound or international calls using a free Vapi number.'
        ]
      },
      {
        id: 'vapi_3',
        phase: 'Step 3 — Webhook (Optional)',
        title: 'Add SocialManager webhook URL in Vapi',
        summary: 'Receive automatic end-of-call transcripts, recordings, and CRM status updates.',
        bullets: [
          'In Vapi Assistant / Account Server URL settings, paste the webhook URL below so call completions sync automatically.'
        ],
        copyItems: [
          { label: 'Vapi Webhook / Server URL', dynamicUrlKey: 'vapiWebhookUrl' }
        ]
      },
      {
        id: 'vapi_4',
        phase: 'Step 4 — Connect & Test',
        title: 'Enter Vapi credentials & verify live API',
        summary: 'Save credentials in AI Calling Agent -> AI Caller Settings -> Vapi tab.',
        bullets: [
          'Fill `Vapi Private API Key`, `Vapi Assistant ID`, and `Vapi Phone Number ID`, click Save, then click Test Connection below.'
        ],
        targetFields: ['Vapi Private API Key', 'Vapi Assistant ID', 'Vapi Phone Number ID']
      }
    ],
    troubleshooting: [
      {
        issue: 'Cannot place outbound calls with free number',
        fix: 'Vapi free numbers are inbound/limited only. Import a verified Twilio, Telnyx, or DIDWW phone number in Vapi Phone Numbers.'
      },
      {
        issue: '401 Unauthorized',
        fix: 'Verify you pasted the Private API Key (not the Public API Key) from Vapi Dashboard -> API Keys.'
      }
    ],
    testButtonLabel: 'Test Vapi Connection'
  },

  retell: {
    id: 'retell',
    name: 'Retell AI Voice Calling',
    shortLabel: 'Retell AI',
    tagline: 'Multi-provider outbound AI calls with Retell Agents, dynamic variables, and webhooks.',
    category: 'Voice AI Telephony',
    badge: 'Voice AI',
    accentBg: 'bg-purple-50',
    accentText: 'text-purple-700',
    dashboardUrl: 'https://dashboard.retellai.com/',
    dashboardLabel: 'Retell Dashboard',
    docsUrl: 'https://docs.retellai.com/deploy/outbound-call',
    docsLabel: 'Retell Outbound Docs',
    steps: [
      {
        id: 'retell_1',
        phase: 'Step 1 — Create Agent',
        title: 'Build your voice agent and copy Agent ID',
        summary: 'Retell agents control voice, LLM prompt, and conversation flow.',
        bullets: [
          'Sign in to `dashboard.retellai.com`, create or open a voice agent, and copy its Agent ID (e.g. `agent_...`).'
        ]
      },
      {
        id: 'retell_2',
        phase: 'Step 2 — Get API Key & Outbound Phone Number',
        title: 'Generate API Key & bind an Outbound Agent number',
        summary: 'Purchase or import a phone number in E.164 format and bind your agent.',
        bullets: [
          'Open System Settings -> API Keys -> Add, enable required Read/Edit permissions, and copy the key.',
          'Open Phone Numbers -> Buy New Number (or import SIP trunk) and assign your agent under Outbound Call Agent.',
          'Note: Newly purchased Retell numbers can have a ~2-minute outbound-call hold (HTTP 409) before first dial.'
        ]
      },
      {
        id: 'retell_3',
        phase: 'Step 3 — Webhook Setup',
        title: 'Configure Retell Webhook URL for transcripts & outcomes',
        summary: 'Register SocialManager as your account-level or agent-level webhook.',
        bullets: [
          'In Retell System settings -> Webhooks tab (or Agent editor -> Webhook settings), paste the callback URL below.'
        ],
        copyItems: [
          { label: 'Retell Webhook URL', dynamicUrlKey: 'retellWebhookUrl' }
        ]
      },
      {
        id: 'retell_4',
        phase: 'Step 4 — Connect & Test',
        title: 'Save Retell credentials & set active',
        summary: 'Configure inside AI Calling Agent -> AI Caller Settings -> Retell AI tab.',
        bullets: [
          'Enter `Retell API Key`, `Retell Agent ID`, and `Outbound Phone Number` (E.164, e.g. `+14155552671`), save, and click Test Connection.'
        ],
        targetFields: ['Retell API Key', 'Retell Agent ID', 'Outbound Phone Number']
      }
    ],
    troubleshooting: [
      {
        issue: 'HTTP 409 on newly purchased number',
        fix: 'Retell places a ~2-minute provisioning hold on brand-new numbers. Wait 2 minutes and retry.'
      },
      {
        issue: '403 Insufficient permissions',
        fix: 'Check Settings -> API Keys in Retell Dashboard and confirm the key has Read/Edit permissions for Agents and Calls.'
      }
    ],
    testButtonLabel: 'Test Retell AI Connection'
  },

  omnidimension: {
    id: 'omnidimension',
    name: 'OmniDimension Voice AI',
    shortLabel: 'OmniDimension',
    tagline: 'Conversational AI outbound calling via OmniDimension Agents and REST API v1.',
    category: 'Voice AI Telephony',
    badge: 'Voice AI',
    accentBg: 'bg-sky-50',
    accentText: 'text-sky-700',
    dashboardUrl: 'https://omnidim.io/api-management',
    dashboardLabel: 'OmniDimension API Portal',
    docsUrl: 'https://docs.omnidim.io/docs/get-started/quickstart',
    docsLabel: 'OmniDimension Docs',
    steps: [
      {
        id: 'omni_1',
        phase: 'Step 1 — Create Agent',
        title: 'Create a voice agent & note the Agent ID',
        summary: 'Configure your telecaller agent inside the OmniDimension Agents dashboard.',
        bullets: [
          'Log in at `omnidim.io/login` -> open Agents (`omnidim.io/agents`), create or select your voice agent, and copy its Agent ID.'
        ],
        verificationNote: 'Exact button/label names inside the logged-in OmniDimension dashboard require sign-in to verify.'
      },
      {
        id: 'omni_2',
        phase: 'Step 2 — Get API Key & Base URL',
        title: 'Generate Bearer API Key in API Management',
        summary: 'OmniDimension authenticates REST calls via `Authorization: Bearer <OMNIDIMENSION_API_KEY>`.',
        bullets: [
          'Open `omnidim.io/api-management` to generate your API key.',
          'Optionally purchase or import a caller phone number (+1 / +91) inside OmniDimension if required by your agent.',
          'Keep Base API URL set to `https://omnidim.io/api/v1` unless your workspace uses a dedicated endpoint.'
        ],
        copyItems: [
          { label: 'Default OmniDimension Base API URL', value: 'https://omnidim.io/api/v1' },
          { label: 'OmniDimension Webhook URL', dynamicUrlKey: 'omnidimensionWebhookUrl' }
        ],
        verificationNote: 'Specific UI menu labels inside `omnidim.io/api-management` could not be verified publicly without signing in.'
      },
      {
        id: 'omni_3',
        phase: 'Step 3 — Connect & Test',
        title: 'Save credentials in AI Caller Settings',
        summary: 'Configure and test OmniDimension directly from AI Calling Agent.',
        bullets: [
          'Open AI Calling Agent -> AI Caller Settings -> OmniDimension tab.',
          'Enter `OmniDimension API Key`, `Agent ID`, `Caller Phone Number` (optional), and `Base API URL`, save, and run Test Connection.'
        ],
        targetFields: ['OmniDimension API Key', 'Agent ID', 'Caller Phone Number', 'Base API URL']
      }
    ],
    troubleshooting: [
      {
        issue: '401 / 403 Authentication failed',
        fix: 'Confirm your key from `omnidim.io/api-management` is active and has no extra whitespace.'
      },
      {
        issue: 'Failed to reach API / 404',
        fix: 'Verify `Base API URL` is `https://omnidim.io/api/v1` (no trailing slash).'
      }
    ],
    testButtonLabel: 'Test OmniDimension Connection'
  },

  gmail_email: {
    id: 'gmail_email',
    name: 'Gmail / Google Workspace OAuth2',
    shortLabel: 'Gmail OAuth',
    tagline: 'Connect multiple Gmail or Google Workspace mailboxes via official Google OAuth 2.0 + Gmail API.',
    category: 'Messaging',
    badge: 'Multi-Account OAuth',
    accentBg: 'bg-rose-50 border-rose-200',
    accentText: 'text-rose-700',
    dashboardUrl: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com',
    dashboardLabel: 'Enable Gmail API',
    docsUrl: 'https://developers.google.com/gmail/api/auth/scopes',
    docsLabel: 'Gmail OAuth Scopes',
    permissions: [
      'https://www.googleapis.com/auth/gmail.modify',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile'
    ],
    steps: [
      {
        id: 'gmail_1',
        phase: 'Step 1 — Create Project & Enable Gmail API',
        title: 'Create your own Google Cloud project & enable Gmail API',
        summary: 'Set up a dedicated Google Cloud project for Email Integration and enable the Gmail API.',
        bullets: [
          'Open Google Cloud Console (`console.cloud.google.com`), click the project selector at the top, and click New Project to create your own Google Cloud project.',
          'With your new project selected, open APIs & Services -> Library, search for "Gmail API", and click Enable.'
        ]
      },
      {
        id: 'gmail_2',
        phase: 'Step 2 — OAuth Consent Screen',
        title: 'Configure the OAuth consent screen & Gmail scopes',
        summary: 'Configure Google Auth Platform / OAuth consent screen and add test users while in Testing status.',
        bullets: [
          'Open APIs & Services -> OAuth consent screen (Google Auth Platform), choose External (or Internal for Google Workspace), and fill in your app name and support email.',
          'Under Scopes / Data Access, ensure the Gmail scopes (`gmail.modify`, `gmail.send`) plus `userinfo.email` and `userinfo.profile` are configured.',
          'While publishing status is Testing, add every Gmail address you plan to connect under Audience -> Test users.'
        ]
      },
      {
        id: 'gmail_3',
        phase: 'Step 3 — Create OAuth 2.0 Credentials',
        title: 'Create a Web Application OAuth 2.0 Client ID',
        summary: 'Generate dedicated Google OAuth 2.0 Client ID and Client Secret credentials for Gmail Integration.',
        bullets: [
          'Open APIs & Services -> Credentials -> Create credentials -> OAuth client ID.',
          'Select Application type: "Web application".',
          'Under Authorized redirect URIs, click Add URI and paste the exact Gmail OAuth Redirect URI below.',
          'Click Create and copy the generated Google OAuth Client ID and Google OAuth Client Secret.'
        ],
        copyItems: [
          { label: 'Gmail OAuth Redirect URI', dynamicUrlKey: 'gmailRedirectUri', hint: 'Must match character-for-character in Google Cloud Console' }
        ]
      },
      {
        id: 'gmail_4',
        phase: 'Step 4 — Connect SocialManager',
        title: 'Provide your Gmail OAuth credentials & authorize mailboxes',
        summary: 'Enter your dedicated Google OAuth Client ID & Secret in Main Settings once, then authorize one or more Gmail mailboxes.',
        bullets: [
          'Open Settings -> Gmail / Google Workspace, paste your Google OAuth Client ID and Google OAuth Client Secret, and click Save Configuration.',
          'Click Test Gmail OAuth Configuration to verify your Gmail API OAuth setup.',
          'Click Connect Gmail / Authorize Account (in Settings, Connected Accounts, or Email Automation) to sign in with Google.'
        ],
        targetFields: ['Google OAuth Client ID (Gmail API)', 'Google OAuth Client Secret (Gmail API)']
      }
    ],
    videoTutorial: {
      title: 'Need help? Watch the Gmail API setup video.',
      url: 'https://drive.google.com/file/d/18EzyaF871O6CdN3BUSDHhpHo-T0dUZvv/view?usp=sharing',
      buttonLabel: 'Watch Video Tutorial'
    },
    troubleshooting: [
      {
        issue: 'Error 400: redirect_uri_mismatch',
        fix: 'Copy the exact Gmail OAuth Redirect URI above into Google Cloud Console Authorized redirect URIs.'
      },
      {
        issue: 'Missing refresh token on reconnect',
        fix: 'Revoke app access in Google Account Security -> Third-party access, then reconnect with consent.'
      }
    ],
    testButtonLabel: 'Test Gmail OAuth Config'
  },

  outlook_email: {
    id: 'outlook_email',
    name: 'Outlook / Microsoft 365 OAuth2',
    shortLabel: 'Outlook OAuth',
    tagline: 'Connect multiple Microsoft Outlook, Hotmail, or Microsoft 365 business mailboxes via Microsoft Graph API.',
    category: 'Messaging',
    badge: 'Microsoft Graph',
    accentBg: 'bg-sky-50 border-sky-200',
    accentText: 'text-sky-700',
    dashboardUrl: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
    dashboardLabel: 'Microsoft Entra App Registrations',
    docsUrl: 'https://learn.microsoft.com/en-us/graph/api/user-sendmail',
    docsLabel: 'Microsoft Graph Mail Docs',
    permissions: [
      'offline_access',
      'User.Read',
      'Mail.ReadWrite',
      'Mail.Send'
    ],
    steps: [
      {
        id: 'ms_1',
        phase: 'Step 1 — Register App in Microsoft Entra',
        title: 'Create App Registration & Redirect URI',
        summary: 'Configure a Web redirect URI and request Microsoft Graph delegated mail permissions.',
        bullets: [
          'Open Azure / Entra Portal -> App registrations -> New registration.',
          'Select "Accounts in any organizational directory and personal Microsoft accounts" (common tenant) unless restricting to your org.',
          'Add a Web Redirect URI matching the exact Outlook callback URL below.'
        ],
        copyItems: [
          { label: 'Outlook OAuth Redirect URI', dynamicUrlKey: 'outlookRedirectUri', hint: 'Paste under Authentication -> Web Redirect URIs' }
        ]
      },
      {
        id: 'ms_2',
        phase: 'Step 2 — Permissions & Credentials',
        title: 'Add Mail.ReadWrite, Mail.Send & Client Secret',
        summary: 'Generate a Client Secret under Certificates & secrets and grant delegated Graph permissions.',
        bullets: [
          'Under API Permissions -> Microsoft Graph -> Delegated permissions, add Mail.ReadWrite, Mail.Send, User.Read, offline_access.',
          'Enter Microsoft Client ID, Client Secret, and Tenant ID (default: common) in Email Settings, then click Connect Outlook Account.'
        ],
        targetFields: ['MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET', 'MICROSOFT_TENANT_ID']
      }
    ],
    troubleshooting: [
      {
        issue: 'AADSTS50011 Redirect URI mismatch',
        fix: 'Ensure the Web Redirect URI in Azure exactly matches the Outlook OAuth Redirect URI shown above.'
      }
    ],
    testButtonLabel: 'Test Outlook OAuth Config'
  },

  smtp_imap: {
    id: 'smtp_imap',
    name: 'Custom SMTP & IMAP Mailboxes',
    shortLabel: 'SMTP / IMAP',
    tagline: 'Connect any custom domain, Zoho, Fastmail, SendGrid, Postmark, or cPanel mailbox with TLS credentials.',
    category: 'Messaging',
    badge: 'Universal Mail',
    accentBg: 'bg-slate-50 border-slate-200',
    accentText: 'text-slate-700',
    dashboardUrl: 'https://nodemailer.com/smtp/',
    dashboardLabel: 'SMTP Reference',
    docsUrl: 'https://imapflow.com/',
    docsLabel: 'IMAP Reference',
    steps: [
      {
        id: 'smtp_1',
        phase: 'Step 1 — Gather Server Host & Ports',
        title: 'Obtain SMTP (outgoing) and optional IMAP (incoming) settings',
        summary: 'Use Port 465 (TLS/SSL) or Port 587 (STARTTLS) for SMTP, and Port 993 (SSL) for IMAP.',
        bullets: [
          'Generate an App Password if your provider enforces 2-Step Verification.',
          'Credentials are encrypted with AES-256-GCM before storage in SQLite.'
        ]
      },
      {
        id: 'smtp_2',
        phase: 'Step 2 — Verify & Save',
        title: 'Connect directly in Email -> Accounts',
        summary: 'Click Add SMTP/IMAP Account, enter host/port/user/password, and let SocialManager run a live handshake check.',
        bullets: [
          'Click "+ Add SMTP / IMAP" inside Email -> Accounts & Settings.',
          'SocialManager verifies live SMTP (and optional IMAP) handshakes before activating the account.'
        ],
        targetFields: ['email_address', 'smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'imap_host', 'imap_port']
      }
    ],
    troubleshooting: [
      {
        issue: 'Greeting never received / ETIMEDOUT',
        fix: 'Verify port (465 SSL vs 587 STARTTLS) and confirm outbound SMTP ports are open on your server/firewall.'
      }
    ],
    testButtonLabel: 'Test SMTP / IMAP Account'
  }
};
