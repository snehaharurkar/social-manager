const { queryOne, execute, getSetting } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { encryptSecret } = require('./cryptoVault');

const seededWaWorkspaces = new Set();

function buildDefaultAiConfig(overrides = {}) {
  return {
    enabled: overrides.enabled !== undefined ? overrides.enabled : true,
    autoReplyEnabled: overrides.autoReplyEnabled !== undefined ? overrides.autoReplyEnabled : true,
    provider: 'auto',
    model: '',
    botName: 'Business Assistant',
    personality: 'Warm, helpful, consultative, and trustworthy',
    tone: 'professional_friendly',
    language: 'auto',
    responseLength: 'concise',
    systemInstructions: 'Answer accurately using the business knowledge base and product catalog. Never fabricate prices, availability, or policies.',
    welcomeMessage: overrides.welcomeMessage || 'Hello {name}! Welcome! How can we assist you today?',
    fallbackMessage: 'Thanks for your message! Let me connect you with a human team member who can help directly.',
    handoffEnabled: true,
    handoffKeywords: 'human,agent,support,representative,manager,call me,talk to someone,speak with someone,complaint',
    handoffName: overrides.handoffName || 'Support Team',
    handoffPhone: overrides.handoffPhone || '',
    handoffEmail: overrides.handoffEmail || '',
    pauseOnHumanTakeover: true,
    resumeAfterMinutes: 120,
    contextWindowMessages: 12,
    qualifyLeads: true,
    businessHours: {
      enabled: false,
      timezone: 'UTC',
      start: '09:00',
      end: '18:00',
      days: [1, 2, 3, 4, 5],
      outOfHoursMessage: 'Thanks for reaching out! Our team is currently offline. Our AI assistant can help or we will reply during business hours.'
    }
  };
}

function buildDefaultWelcomeConfig(overrides = {}) {
  return {
    enabled: true,
    sendOnFirstInbound: true,
    message: overrides.welcomeMessage || 'Hello {name}! Welcome to our WhatsApp Desk. How can we help you today?',
    interactiveType: 'buttons',
    headerText: 'Welcome',
    footerText: 'Tap an option below or type your question',
    buttonText: 'View Menu',
    options: [
      { id: 'opt_products', title: 'Products', description: 'Explore our catalog and offerings', actionType: 'reply', responseText: 'Here are our featured products!', tag: 'interested_products', assignTo: '' },
      { id: 'opt_services', title: 'Services', description: 'View services and packages', actionType: 'reply', responseText: 'We offer customized services tailored to your goals.', tag: 'interested_services', assignTo: '' },
      { id: 'opt_pricing', title: 'Pricing', description: 'Plans, packages & quotes', actionType: 'reply', responseText: 'Please let us know which product or plan you are looking at.', tag: 'pricing_inquiry', assignTo: '' },
      { id: 'opt_support', title: 'Support', description: 'Get technical or order help', actionType: 'reply', responseText: 'Our support team is here to help!', tag: 'support', assignTo: '' },
      { id: 'opt_appointment', title: 'Book Appointment', description: 'Schedule a call or demo', actionType: 'reply', responseText: 'We would love to schedule a session! Share your preferred date/time.', tag: 'booking_request', assignTo: '' },
      { id: 'opt_human', title: 'Talk to Human', description: 'Connect directly with our team', actionType: 'handoff', responseText: 'Connecting you with a human team member now!', tag: 'human_requested', assignTo: '' }
    ]
  };
}

function buildDefaultMessagingSettings() {
  return {
    requireOptInForCampaigns: true,
    enforce24hWindowForFreeform: true,
    optOutKeywords: 'STOP,UNSUBSCRIBE,CANCEL,END,QUIT,OPT OUT',
    optInKeywords: 'START,SUBSCRIBE,YES,OPT IN',
    dailyRateLimit: 1000,
    minSecondsBetweenSameRecipient: 10,
    maxFollowupsPerWeek: 3,
    respectBusinessHoursForFollowups: true
  };
}

function buildDefaultEcommerceConfig() {
  return {
    enabled: false,
    storeName: '',
    orderConfirmationTemplate: 'Hi {{name}}, your order #{{order_id}} for {{amount}} is confirmed! Thank you for shopping with us.',
    paymentConfirmationTemplate: 'Payment received! Thank you {{name}}, we confirmed {{amount}} for order #{{order_id}}.',
    paymentPendingTemplate: 'Reminder {{name}}: payment for order #{{order_id}} ({{amount}}) is still pending. Reply if you need assistance.',
    shippingUpdateTemplate: 'Good news {{name}}! Order #{{order_id}} has shipped via {{carrier}}. Tracking: {{tracking_url}}',
    deliveryNotificationTemplate: 'Delivered! Your order #{{order_id}} has arrived. Let us know if you need anything!',
    abandonedCartTemplate: 'Hi {{name}}, you left items in your cart ({{cart_summary}}). Reply here if you have any questions.',
    feedbackRequestTemplate: 'Hi {{name}}, thank you for your recent order #{{order_id}}! How would you rate your experience (1-5)?',
    catalogId: '',
    useApprovedTemplatesWhenRequired: true
  };
}

async function ensureWhatsAppSchema(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  if (seededWaWorkspaces.has(wsId)) return;

  try {
    const acctRow = await queryOne('SELECT COUNT(*)::int AS c FROM whatsapp_accounts WHERE workspace_id = $1', [wsId]);
    if (Number(acctRow?.c || 0) === 0) {
      const legacyPhoneId = ((await getSetting('WHATSAPP_PHONE_NUMBER_ID', wsId)) || '').trim();
      const legacyToken = ((await getSetting('WHATSAPP_ACCESS_TOKEN', wsId)) || '').trim();
      const legacyVerify = ((await getSetting('WHATSAPP_VERIFY_TOKEN', wsId)) || 'social_manager_wa_token').trim();
      const legacyKb = ((await getSetting('WHATSAPP_KNOWLEDGE_BASE', wsId)) || '').trim();

      if (legacyPhoneId || legacyToken || legacyKb) {
        const acctId = `wa_${wsId.slice(0, 8)}`;
        const connType = legacyPhoneId && legacyToken ? 'cloud_api' : 'baileys_qr';
        await execute(
          `INSERT INTO whatsapp_accounts (
            id, workspace_id, account_name, business_name, phone_number, connection_type,
            phone_number_id, access_token_enc, verify_token, status, is_default,
            ai_config_json, welcome_config_json, messaging_settings_json, ecommerce_config_json
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb)
          ON CONFLICT (id) DO NOTHING`,
          [
            acctId,
            wsId,
            'Primary WhatsApp Business',
            'Primary Business',
            '',
            connType,
            legacyPhoneId,
            legacyToken ? encryptSecret(legacyToken) : null,
            legacyVerify,
            legacyPhoneId && legacyToken ? 'active' : 'disconnected',
            JSON.stringify(buildDefaultAiConfig()),
            JSON.stringify(buildDefaultWelcomeConfig()),
            JSON.stringify(buildDefaultMessagingSettings()),
            JSON.stringify(buildDefaultEcommerceConfig())
          ]
        );
      }
    }

    seededWaWorkspaces.add(wsId);
  } catch (err) {
    console.warn('[WhatsAppSchema] Seed warning:', err.message);
  }
}

module.exports = {
  ensureWhatsAppSchema,
  buildDefaultAiConfig,
  buildDefaultWelcomeConfig,
  buildDefaultMessagingSettings,
  buildDefaultEcommerceConfig
};
