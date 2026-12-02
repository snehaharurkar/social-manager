const { db, getSetting } = require('../db');
const { encryptSecret } = require('./cryptoVault');

let initialized = false;

function safeAlter(sql) {
  try {
    db.exec(sql);
  } catch {
    // Column already exists
  }
}

function buildDefaultAiConfig() {
  return {
    enabled: getSetting('WHATSAPP_AUTO_REPLY_ENABLED') !== '0',
    autoReplyEnabled: getSetting('WHATSAPP_AUTO_REPLY_ENABLED') !== '0',
    provider: 'auto', // 'auto' | 'gemini' | 'openai'
    model: '',
    botName: 'Business Assistant',
    personality: 'Warm, helpful, consultative, and trustworthy',
    tone: 'professional_friendly', // 'professional_friendly' | 'casual' | 'formal' | 'concise'
    language: 'auto', // 'auto' | 'en' | 'hi' | 'es' | etc.
    responseLength: 'concise', // 'short' | 'concise' | 'detailed'
    systemInstructions: 'Answer accurately using the business knowledge base and product catalog. Never fabricate prices, availability, or policies.',
    welcomeMessage: getSetting('WHATSAPP_WELCOME_MESSAGE') || 'Hello {name}! Welcome! How can we assist you today?',
    fallbackMessage: 'Thanks for your message! Let me connect you with a human team member who can help directly.',
    handoffEnabled: true,
    handoffKeywords: 'human,agent,support,representative,manager,call me,talk to someone,speak with someone,complaint',
    handoffName: getSetting('WHATSAPP_HUMAN_HELP_NAME') || 'Support Team',
    handoffPhone: getSetting('WHATSAPP_HUMAN_HELP_PHONE') || '',
    handoffEmail: getSetting('WHATSAPP_HUMAN_HELP_EMAIL') || '',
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

function buildDefaultWelcomeConfig() {
  return {
    enabled: true,
    sendOnFirstInbound: true,
    message: getSetting('WHATSAPP_WELCOME_MESSAGE') || 'Hello {name}! Welcome to our WhatsApp Desk. How can we help you today?',
    interactiveType: 'buttons', // 'none' | 'buttons' | 'list'
    headerText: 'Welcome',
    footerText: 'Tap an option below or type your question',
    buttonText: 'View Menu',
    options: [
      {
        id: 'opt_products',
        title: 'Products',
        description: 'Explore our catalog and offerings',
        actionType: 'reply',
        responseText: 'Here are our featured products! Tell us which item you would like pricing or details on.',
        tag: 'interested_products',
        assignTo: ''
      },
      {
        id: 'opt_services',
        title: 'Services',
        description: 'View services and packages',
        actionType: 'reply',
        responseText: 'We offer customized services tailored to your goals. Share your requirements and we will suggest the best fit.',
        tag: 'interested_services',
        assignTo: ''
      },
      {
        id: 'opt_pricing',
        title: 'Pricing',
        description: 'Plans, packages & quotes',
        actionType: 'reply',
        responseText: 'Please let us know which product or plan you are looking at so we can share exact pricing.',
        tag: 'pricing_inquiry',
        assignTo: ''
      },
      {
        id: 'opt_support',
        title: 'Support',
        description: 'Get technical or order help',
        actionType: 'reply',
        responseText: 'Our support team is here to help! Briefly describe your issue or share your order ID.',
        tag: 'support',
        assignTo: ''
      },
      {
        id: 'opt_appointment',
        title: 'Book Appointment',
        description: 'Schedule a call or demo',
        actionType: 'reply',
        responseText: 'We would love to schedule a session! Share your preferred date, time, and email.',
        tag: 'booking_request',
        assignTo: ''
      },
      {
        id: 'opt_human',
        title: 'Talk to Human',
        description: 'Connect directly with our team',
        actionType: 'handoff',
        responseText: 'Connecting you with a human team member now. Someone will reply shortly!',
        tag: 'human_requested',
        assignTo: ''
      }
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
    abandonedCartTemplate: 'Hi {{name}}, you left items in your cart ({{cart_summary}}). Reply here if you have any questions before completing checkout.',
    feedbackRequestTemplate: 'Hi {{name}}, thank you for your recent order #{{order_id}}! How would you rate your experience (1-5)?',
    catalogId: '',
    useApprovedTemplatesWhenRequired: true
  };
}

function ensureWhatsAppSchema() {
  if (initialized) return;
  initialized = true;

  // 1. Multi-Account WhatsApp Business Registry
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_accounts (
      id TEXT PRIMARY KEY,
      account_name TEXT NOT NULL,
      business_name TEXT DEFAULT '',
      phone_number TEXT DEFAULT '',
      connection_type TEXT NOT NULL DEFAULT 'cloud_api',
      phone_number_id TEXT DEFAULT '',
      waba_id TEXT DEFAULT '',
      app_secret_enc TEXT,
      access_token_enc TEXT,
      verify_token TEXT DEFAULT 'social_manager_wa_token',
      profile_picture_url TEXT,
      business_profile_json TEXT DEFAULT '{}',
      status TEXT DEFAULT 'disconnected',
      last_error TEXT,
      last_tested_at DATETIME,
      last_webhook_at DATETIME,
      webhook_status TEXT DEFAULT 'unverified',
      is_default INTEGER DEFAULT 0,
      ai_config_json TEXT DEFAULT '{}',
      welcome_config_json TEXT DEFAULT '{}',
      messaging_settings_json TEXT DEFAULT '{}',
      ecommerce_config_json TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 2. Migrate & Extend whatsapp_contacts for multi-account isolation + CRM + AI lead qualification
  safeAlter("ALTER TABLE whatsapp_contacts ADD COLUMN account_id TEXT DEFAULT ''");
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN email TEXT');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN location TEXT');
  safeAlter("ALTER TABLE whatsapp_contacts ADD COLUMN custom_fields_json TEXT DEFAULT '{}'");
  safeAlter("ALTER TABLE whatsapp_contacts ADD COLUMN opt_in_status TEXT DEFAULT 'opted_in'");
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN opted_out_at DATETIME');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN assigned_to TEXT');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN owner TEXT');
  safeAlter("ALTER TABLE whatsapp_contacts ADD COLUMN lead_quality TEXT DEFAULT 'warm'");
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN lead_score INTEGER DEFAULT 20');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN intent TEXT');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN budget TEXT');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN requirements TEXT');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN urgency TEXT');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN ai_paused INTEGER DEFAULT 0');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN ai_paused_until DATETIME');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN ai_last_summary TEXT');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN last_inbound_at DATETIME');
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN is_important INTEGER DEFAULT 0');
  safeAlter("ALTER TABLE whatsapp_contacts ADD COLUMN conversation_status TEXT DEFAULT 'open'");
  safeAlter('ALTER TABLE whatsapp_contacts ADD COLUMN unread_count INTEGER DEFAULT 0');
  safeAlter("ALTER TABLE whatsapp_contacts ADD COLUMN list_ids_json TEXT DEFAULT '[]'");

  // Safely migrate phone_number UNIQUE -> UNIQUE(account_id, phone_number) so multiple WA accounts never overwrite each other
  try {
    const contactsMeta = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='whatsapp_contacts'").get();
    if (contactsMeta && /phone_number\s+TEXT\s+UNIQUE/i.test(contactsMeta.sql)) {
      db.exec('BEGIN TRANSACTION');
      db.exec(`
        CREATE TABLE whatsapp_contacts_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          account_id TEXT DEFAULT '',
          phone_number TEXT NOT NULL,
          name TEXT,
          email TEXT,
          location TEXT,
          source TEXT DEFAULT 'manual',
          status TEXT DEFAULT 'new',
          tags TEXT,
          notes TEXT,
          custom_fields_json TEXT DEFAULT '{}',
          opt_in_status TEXT DEFAULT 'opted_in',
          opted_out_at DATETIME,
          assigned_to TEXT,
          owner TEXT,
          lead_quality TEXT DEFAULT 'warm',
          lead_score INTEGER DEFAULT 20,
          intent TEXT,
          budget TEXT,
          requirements TEXT,
          urgency TEXT,
          ai_paused INTEGER DEFAULT 0,
          ai_paused_until DATETIME,
          ai_last_summary TEXT,
          last_contacted_at DATETIME,
          last_inbound_at DATETIME,
          is_important INTEGER DEFAULT 0,
          conversation_status TEXT DEFAULT 'open',
          unread_count INTEGER DEFAULT 0,
          list_ids_json TEXT DEFAULT '[]',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO whatsapp_contacts_v2 (
          id, account_id, phone_number, name, email, location, source, status, tags, notes,
          custom_fields_json, opt_in_status, opted_out_at, assigned_to, owner, lead_quality,
          lead_score, intent, budget, requirements, urgency, ai_paused, ai_paused_until,
          ai_last_summary, last_contacted_at, last_inbound_at, is_important,
          conversation_status, unread_count, list_ids_json, created_at, updated_at
        )
        SELECT
          id, COALESCE(account_id, ''), phone_number, name, email, location, source, status, tags, notes,
          COALESCE(custom_fields_json, '{}'), COALESCE(opt_in_status, 'opted_in'), opted_out_at, assigned_to, owner,
          COALESCE(lead_quality, 'warm'), COALESCE(lead_score, 20), intent, budget, requirements, urgency,
          COALESCE(ai_paused, 0), ai_paused_until, ai_last_summary, last_contacted_at, last_inbound_at,
          COALESCE(is_important, 0), COALESCE(conversation_status, 'open'), COALESCE(unread_count, 0),
          COALESCE(list_ids_json, '[]'), created_at, updated_at
        FROM whatsapp_contacts;
        DROP TABLE whatsapp_contacts;
        ALTER TABLE whatsapp_contacts_v2 RENAME TO whatsapp_contacts;
      `);
      db.exec('COMMIT');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_contacts_acct_phone ON whatsapp_contacts(account_id, phone_number)');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    console.warn('[WhatsAppSchema] whatsapp_contacts migration warning:', err.message);
  }

  // 3. Extend whatsapp_messages for multi-account + media + interactive + status tracking
  safeAlter("ALTER TABLE whatsapp_messages ADD COLUMN account_id TEXT DEFAULT ''");
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN external_message_id TEXT');
  safeAlter("ALTER TABLE whatsapp_messages ADD COLUMN message_type TEXT DEFAULT 'text'");
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN media_url TEXT');
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN media_mime TEXT');
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN media_filename TEXT');
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN interactive_json TEXT');
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN template_name TEXT');
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN ai_generated INTEGER DEFAULT 0');
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN model_used TEXT');
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN delivery_error TEXT');
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN delivered_at DATETIME');
  safeAlter('ALTER TABLE whatsapp_messages ADD COLUMN read_at DATETIME');

  db.exec('CREATE INDEX IF NOT EXISTS idx_wa_msg_acct_phone ON whatsapp_messages(account_id, phone_number, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_wa_msg_ext ON whatsapp_messages(external_message_id)');

  // 4. Internal Team Notes on Conversations
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_conversation_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      contact_id INTEGER,
      phone_number TEXT NOT NULL,
      author TEXT DEFAULT 'Team',
      note_text TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 5. Knowledge Base Sources (per account or global)
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_knowledge_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT DEFAULT '',
      title TEXT NOT NULL,
      source_type TEXT DEFAULT 'faq',
      content TEXT NOT NULL,
      tags TEXT DEFAULT '',
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 6. WhatsApp Templates Registry
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      meta_template_id TEXT,
      name TEXT NOT NULL,
      category TEXT DEFAULT 'UTILITY',
      language TEXT DEFAULT 'en_US',
      status TEXT DEFAULT 'LOCAL_DRAFT',
      header_type TEXT DEFAULT 'NONE',
      header_text TEXT DEFAULT '',
      body_text TEXT NOT NULL,
      footer_text TEXT DEFAULT '',
      buttons_json TEXT DEFAULT '[]',
      variables_json TEXT DEFAULT '[]',
      components_json TEXT DEFAULT '[]',
      rejection_reason TEXT,
      synced_from_meta INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(account_id, name, language)
    )
  `);

  // 7. Contact Lists & Segments
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT DEFAULT '',
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS whatsapp_list_members (
      list_id INTEGER NOT NULL,
      contact_id INTEGER NOT NULL,
      added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (list_id, contact_id)
    );

    CREATE TABLE IF NOT EXISTS whatsapp_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT DEFAULT '',
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      rules_json TEXT NOT NULL DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 8. Broadcast Campaigns & Recipients
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT DEFAULT 'draft',
      message_type TEXT DEFAULT 'text',
      body_text TEXT DEFAULT '',
      media_url TEXT,
      media_filename TEXT,
      template_name TEXT,
      template_language TEXT,
      template_params_json TEXT DEFAULT '[]',
      interactive_json TEXT,
      audience_filter_json TEXT DEFAULT '{}',
      excluded_contact_ids_json TEXT DEFAULT '[]',
      scheduled_at DATETIME,
      timezone TEXT DEFAULT 'UTC',
      total_recipients INTEGER DEFAULT 0,
      sent_count INTEGER DEFAULT 0,
      delivered_count INTEGER DEFAULT 0,
      read_count INTEGER DEFAULT 0,
      failed_count INTEGER DEFAULT 0,
      reply_count INTEGER DEFAULT 0,
      started_at DATETIME,
      completed_at DATETIME,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS whatsapp_campaign_recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      contact_id INTEGER,
      phone_number TEXT NOT NULL,
      contact_name TEXT,
      status TEXT DEFAULT 'pending',
      external_message_id TEXT,
      error_message TEXT,
      sent_at DATETIME,
      delivered_at DATETIME,
      read_at DATETIME,
      replied_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_wa_camp_rec ON whatsapp_campaign_recipients(campaign_id, status);
    CREATE INDEX IF NOT EXISTS idx_wa_camp_ext ON whatsapp_campaign_recipients(external_message_id);
  `);

  // 9. Follow-Up Sequences & Enrollments
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_followup_sequences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      trigger_event TEXT DEFAULT 'inquiry_no_reply',
      steps_json TEXT NOT NULL DEFAULT '[]',
      stop_on_reply INTEGER DEFAULT 1,
      stop_on_converted INTEGER DEFAULT 1,
      stop_on_opt_out INTEGER DEFAULT 1,
      respect_business_hours INTEGER DEFAULT 1,
      max_followups INTEGER DEFAULT 4,
      min_hours_between INTEGER DEFAULT 12,
      is_enabled INTEGER DEFAULT 1,
      enrolled_count INTEGER DEFAULT 0,
      completed_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS whatsapp_followup_enrollments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sequence_id INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      contact_id INTEGER,
      phone_number TEXT NOT NULL,
      current_step INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      next_send_at DATETIME,
      stop_reason TEXT,
      context_json TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_wa_fup_due ON whatsapp_followup_enrollments(status, next_send_at);
  `);

  // 10. Visual Workflow Automation Builder & Execution Engine
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_workflows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT DEFAULT '',
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      trigger_type TEXT NOT NULL DEFAULT 'incoming_message',
      trigger_config_json TEXT DEFAULT '{}',
      nodes_json TEXT NOT NULL DEFAULT '[]',
      edges_json TEXT NOT NULL DEFAULT '[]',
      is_enabled INTEGER DEFAULT 1,
      is_draft INTEGER DEFAULT 0,
      run_count INTEGER DEFAULT 0,
      last_run_at DATETIME,
      last_status TEXT,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS whatsapp_workflow_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workflow_id INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      contact_id INTEGER,
      phone_number TEXT,
      trigger_event TEXT,
      context_json TEXT DEFAULT '{}',
      current_node_id TEXT,
      status TEXT DEFAULT 'pending',
      next_run_at DATETIME,
      step_history_json TEXT DEFAULT '[]',
      error_message TEXT,
      retry_count INTEGER DEFAULT 0,
      event_dedup_key TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_wa_wf_runs_due ON whatsapp_workflow_runs(status, next_run_at);
  `);

  // 11. Scheduled Messages
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_scheduled_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      title TEXT DEFAULT '',
      target_type TEXT DEFAULT 'contact',
      recipients_json TEXT NOT NULL DEFAULT '[]',
      message_type TEXT DEFAULT 'text',
      content TEXT DEFAULT '',
      media_url TEXT,
      interactive_json TEXT,
      template_name TEXT,
      template_language TEXT DEFAULT 'en_US',
      template_params_json TEXT DEFAULT '[]',
      scheduled_at DATETIME NOT NULL,
      timezone TEXT DEFAULT 'UTC',
      recurrence TEXT DEFAULT 'none',
      status TEXT DEFAULT 'pending',
      sent_count INTEGER DEFAULT 0,
      failed_count INTEGER DEFAULT 0,
      error_message TEXT,
      retry_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_wa_sched_due ON whatsapp_scheduled_messages(status, scheduled_at);
  `);

  // 12. WhatsApp Flows & Form Submissions
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_flows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      meta_flow_id TEXT,
      name TEXT NOT NULL,
      category TEXT DEFAULT 'OTHER',
      flow_json TEXT NOT NULL DEFAULT '{}',
      status TEXT DEFAULT 'DRAFT',
      endpoint_uri TEXT,
      submission_count INTEGER DEFAULT 0,
      sync_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS whatsapp_flow_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      flow_id INTEGER,
      account_id TEXT NOT NULL,
      contact_id INTEGER,
      phone_number TEXT NOT NULL,
      response_json TEXT NOT NULL DEFAULT '{}',
      crm_synced INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 13. E-Commerce Events Log
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_ecommerce_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      order_id TEXT,
      phone_number TEXT,
      customer_name TEXT,
      amount TEXT,
      currency TEXT DEFAULT 'INR',
      payload_json TEXT DEFAULT '{}',
      status TEXT DEFAULT 'processed',
      error_message TEXT,
      message_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 14. Webhook Idempotency & Automation Execution Logs
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_webhook_events (
      event_key TEXT PRIMARY KEY,
      account_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS whatsapp_automation_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT,
      source_type TEXT NOT NULL,
      source_id TEXT,
      phone_number TEXT,
      event_name TEXT NOT NULL,
      status TEXT NOT NULL,
      details TEXT,
      error_message TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 15. Migrate legacy global WhatsApp settings/data cleanly on first upgrade
  const acctCount = db.prepare('SELECT COUNT(*) as c FROM whatsapp_accounts').get().c;
  if (acctCount === 0) {
    const legacyPhoneId = (getSetting('WHATSAPP_PHONE_NUMBER_ID') || '').trim();
    const legacyToken = (getSetting('WHATSAPP_ACCESS_TOKEN') || '').trim();
    const legacyVerify = (getSetting('WHATSAPP_VERIFY_TOKEN') || 'social_manager_wa_token').trim();
    const legacyContacts = db.prepare('SELECT COUNT(*) as c FROM whatsapp_contacts').get().c;
    const legacyMsgs = db.prepare('SELECT COUNT(*) as c FROM whatsapp_messages').get().c;
    const legacyKb = (getSetting('WHATSAPP_KNOWLEDGE_BASE') || '').trim();

    if (legacyPhoneId || legacyToken || legacyContacts > 0 || legacyMsgs > 0 || legacyKb) {
      const connType = legacyPhoneId && legacyToken ? 'cloud_api' : 'baileys_qr';
      db.prepare(`
        INSERT INTO whatsapp_accounts (
          id, account_name, business_name, phone_number, connection_type,
          phone_number_id, access_token_enc, verify_token, status, is_default,
          ai_config_json, welcome_config_json, messaging_settings_json, ecommerce_config_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
      `).run(
        'wa_default',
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
      );

      db.prepare("UPDATE whatsapp_contacts SET account_id = 'wa_default' WHERE account_id = '' OR account_id IS NULL").run();
      db.prepare("UPDATE whatsapp_messages SET account_id = 'wa_default' WHERE account_id = '' OR account_id IS NULL").run();

      if (legacyKb) {
        db.prepare(`
          INSERT INTO whatsapp_knowledge_sources (account_id, title, source_type, content, is_active)
          VALUES ('wa_default', 'Primary Business Knowledge Base', 'faq', ?, 1)
        `).run(legacyKb);
      }
    }
  }
}

module.exports = {
  ensureWhatsAppSchema,
  buildDefaultAiConfig,
  buildDefaultWelcomeConfig,
  buildDefaultMessagingSettings,
  buildDefaultEcommerceConfig
};
