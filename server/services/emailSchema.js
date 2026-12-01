const { db, getSetting, setSetting } = require('../db');

let emailSchemaInitialized = false;

function ensureEmailSchema() {
  if (emailSchemaInitialized) return;
  emailSchemaInitialized = true;

  const safeAlter = (sql) => {
    try { db.exec(sql); } catch {}
  };

  // 1. Connected Multi-Account Email Accounts (Gmail OAuth, Microsoft/Outlook OAuth, SMTP/IMAP)
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_accounts (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL, -- 'gmail_oauth' | 'microsoft_oauth' | 'smtp_imap'
      email_address TEXT NOT NULL,
      display_name TEXT,
      custom_label TEXT,
      avatar_url TEXT,
      sender_name TEXT,
      reply_to TEXT,
      signature_html TEXT,
      is_default INTEGER DEFAULT 0,
      daily_limit INTEGER DEFAULT 500,
      sent_today INTEGER DEFAULT 0,
      last_sent_date TEXT,
      oauth_access_token_enc TEXT,
      oauth_refresh_token_enc TEXT,
      token_expires_at INTEGER,
      scopes TEXT,
      smtp_host TEXT,
      smtp_port INTEGER,
      smtp_secure INTEGER DEFAULT 1,
      smtp_user TEXT,
      smtp_pass_enc TEXT,
      imap_host TEXT,
      imap_port INTEGER,
      imap_secure INTEGER DEFAULT 1,
      imap_user TEXT,
      imap_pass_enc TEXT,
      status TEXT DEFAULT 'active', -- 'active' | 'needs_reauth' | 'error' | 'paused'
      last_error TEXT,
      last_synced_at DATETIME,
      sync_cursor TEXT,
      provider_account_id TEXT,
      connected_at DATETIME,
      last_reauth_at DATETIME,
      metadata_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  safeAlter('ALTER TABLE email_accounts ADD COLUMN provider_account_id TEXT');
  safeAlter('ALTER TABLE email_accounts ADD COLUMN connected_at DATETIME');
  safeAlter('ALTER TABLE email_accounts ADD COLUMN last_reauth_at DATETIME');

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_oauth_states (
      state_nonce TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      return_origin TEXT,
      account_id TEXT,
      expires_at INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 2. Unified Email Messages & Threads
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      provider_message_id TEXT,
      thread_id TEXT,
      message_id_header TEXT,
      in_reply_to TEXT,
      references_header TEXT,
      folder TEXT DEFAULT 'inbox', -- 'inbox' | 'sent' | 'drafts' | 'scheduled' | 'archive' | 'spam' | 'trash'
      direction TEXT NOT NULL DEFAULT 'inbound', -- 'inbound' | 'outbound'
      from_name TEXT,
      from_email TEXT,
      to_json TEXT DEFAULT '[]',
      cc_json TEXT DEFAULT '[]',
      bcc_json TEXT DEFAULT '[]',
      reply_to TEXT,
      subject TEXT,
      snippet TEXT,
      body_text TEXT,
      body_html TEXT,
      attachments_json TEXT DEFAULT '[]',
      has_attachments INTEGER DEFAULT 0,
      is_read INTEGER DEFAULT 0,
      is_starred INTEGER DEFAULT 0,
      is_urgent INTEGER DEFAULT 0,
      assigned_to TEXT,
      internal_notes TEXT,
      labels_json TEXT DEFAULT '[]',
      ai_category TEXT,
      ai_intent TEXT,
      ai_sentiment TEXT,
      ai_summary TEXT,
      ai_urgency_score INTEGER,
      ai_extracted_json TEXT,
      contact_id INTEGER,
      campaign_id INTEGER,
      sequence_id INTEGER,
      automation_id INTEGER,
      tracking_token TEXT UNIQUE,
      opened_at DATETIME,
      open_count INTEGER DEFAULT 0,
      clicked_at DATETIME,
      click_count INTEGER DEFAULT 0,
      replied_at DATETIME,
      bounced_at DATETIME,
      status TEXT DEFAULT 'received', -- 'received' | 'draft' | 'scheduled' | 'sending' | 'sent' | 'delivered' | 'failed' | 'bounced'
      error_message TEXT,
      retry_count INTEGER DEFAULT 0,
      scheduled_at DATETIME,
      timezone TEXT DEFAULT 'UTC',
      sent_at DATETIME,
      received_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_em_acct_prov_msg ON email_messages(account_id, provider_message_id) WHERE provider_message_id IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_em_thread ON email_messages(thread_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_em_folder ON email_messages(account_id, folder, status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_em_sched ON email_messages(status, scheduled_at)');

  // 3. Central Contacts, Lists, Segments & Suppression
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      name TEXT,
      first_name TEXT,
      last_name TEXT,
      company TEXT,
      phone TEXT,
      job_title TEXT,
      source TEXT DEFAULT 'manual',
      lead_status TEXT DEFAULT 'new', -- 'new' | 'contacted' | 'engaged' | 'interested' | 'qualified' | 'customer' | 'converted' | 'lost'
      lead_score INTEGER DEFAULT 20,
      tags_json TEXT DEFAULT '[]',
      custom_fields_json TEXT DEFAULT '{}',
      consent_status TEXT DEFAULT 'subscribed', -- 'subscribed' | 'unsubscribed' | 'bounced' | 'suppressed' | 'pending'
      unsubscribed_at DATETIME,
      bounced_at DATETIME,
      unsubscribe_token TEXT UNIQUE,
      last_emailed_at DATETIME,
      last_replied_at DATETIME,
      last_opened_at DATETIME,
      last_clicked_at DATETIME,
      emails_sent_count INTEGER DEFAULT 0,
      emails_replied_count INTEGER DEFAULT 0,
      assigned_to TEXT,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_contact_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_contact_list_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_id INTEGER NOT NULL,
      contact_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(list_id, contact_id)
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      rules_json TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_suppressions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      reason TEXT DEFAULT 'unsubscribed', -- 'unsubscribed' | 'hard_bounce' | 'manual' | 'complaint'
      source TEXT DEFAULT 'user',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 4. Reusable Responsive Email Templates
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT DEFAULT 'general',
      subject TEXT,
      preheader TEXT,
      body_html TEXT NOT NULL,
      body_text TEXT,
      blocks_json TEXT,
      brand_config_json TEXT,
      is_system INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 5. Email Campaigns & Per-Recipient Delivery Tracking
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      campaign_type TEXT DEFAULT 'newsletter', -- 'newsletter' | 'announcement' | 'promotional' | 'product_update' | 'onboarding' | 'outreach'
      account_id TEXT,
      template_id INTEGER,
      subject TEXT NOT NULL,
      preheader TEXT,
      body_html TEXT NOT NULL,
      body_text TEXT,
      list_id INTEGER,
      segment_id INTEGER,
      segment_rules_json TEXT,
      exclude_unsubscribed INTEGER DEFAULT 1,
      track_opens INTEGER DEFAULT 1,
      track_clicks INTEGER DEFAULT 1,
      status TEXT DEFAULT 'draft', -- 'draft' | 'scheduled' | 'running' | 'paused' | 'completed' | 'failed'
      scheduled_at DATETIME,
      repeat_interval TEXT DEFAULT 'none', -- 'none' | 'weekly' | 'monthly'
      timezone TEXT DEFAULT 'UTC',
      total_recipients INTEGER DEFAULT 0,
      sent_count INTEGER DEFAULT 0,
      delivered_count INTEGER DEFAULT 0,
      failed_count INTEGER DEFAULT 0,
      open_count INTEGER DEFAULT 0,
      click_count INTEGER DEFAULT 0,
      reply_count INTEGER DEFAULT 0,
      bounce_count INTEGER DEFAULT 0,
      unsubscribe_count INTEGER DEFAULT 0,
      started_at DATETIME,
      completed_at DATETIME,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_campaign_recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      contact_id INTEGER,
      email TEXT NOT NULL,
      variables_json TEXT DEFAULT '{}',
      status TEXT DEFAULT 'pending', -- 'pending' | 'sending' | 'sent' | 'failed' | 'skipped' | 'bounced'
      message_row_id INTEGER,
      tracking_token TEXT,
      error_message TEXT,
      retry_count INTEGER DEFAULT 0,
      sent_at DATETIME,
      opened_at DATETIME,
      clicked_at DATETIME,
      replied_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(campaign_id, email)
    )
  `);

  // 6. Native Visual Email Automations & Execution Runs
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_automations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      trigger_type TEXT NOT NULL, -- 'new_contact' | 'contact_registration' | 'form_submission' | 'new_lead' | 'incoming_email' | 'email_opened' | 'email_clicked' | 'purchase_event' | 'appointment_booking' | 'tag_added' | 'status_changed' | 'scheduled_time' | 'custom_event' | 'webhook_event'
      trigger_config_json TEXT DEFAULT '{}',
      nodes_json TEXT NOT NULL,
      edges_json TEXT DEFAULT '[]',
      account_id TEXT,
      is_active INTEGER DEFAULT 1,
      run_count INTEGER DEFAULT 0,
      last_run_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_automation_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      automation_id INTEGER NOT NULL,
      contact_id INTEGER,
      email TEXT,
      trigger_event TEXT,
      context_json TEXT DEFAULT '{}',
      current_node_id TEXT,
      next_run_at DATETIME,
      status TEXT DEFAULT 'running', -- 'running' | 'waiting' | 'completed' | 'failed' | 'stopped'
      error_message TEXT,
      log_json TEXT DEFAULT '[]',
      dedup_key TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_em_auto_runs_due ON email_automation_runs(status, next_run_at)');

  // 7. Automated Email Sequences (Drip Series) & Enrollments
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_sequences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      sequence_type TEXT DEFAULT 'nurture', -- 'welcome' | 'nurture' | 'onboarding' | 'inquiry_followup' | 'appointment_reminder' | 'abandoned_inquiry' | 'reengagement' | 'feedback' | 'retention' | 'post_purchase'
      account_id TEXT,
      description TEXT,
      stop_on_reply INTEGER DEFAULT 1,
      stop_on_converted INTEGER DEFAULT 1,
      stop_on_unsubscribe INTEGER DEFAULT 1,
      quiet_hours_start TEXT DEFAULT '21:00',
      quiet_hours_end TEXT DEFAULT '08:00',
      timezone TEXT DEFAULT 'UTC',
      max_followups INTEGER DEFAULT 5,
      is_active INTEGER DEFAULT 1,
      enrolled_count INTEGER DEFAULT 0,
      completed_count INTEGER DEFAULT 0,
      replied_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_sequence_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sequence_id INTEGER NOT NULL,
      step_order INTEGER NOT NULL,
      delay_value INTEGER DEFAULT 1,
      delay_unit TEXT DEFAULT 'days', -- 'minutes' | 'hours' | 'days'
      subject TEXT NOT NULL,
      body_html TEXT NOT NULL,
      body_text TEXT,
      template_id INTEGER,
      use_ai INTEGER DEFAULT 0,
      ai_prompt TEXT,
      condition_json TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_sequence_enrollments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sequence_id INTEGER NOT NULL,
      contact_id INTEGER,
      email TEXT NOT NULL,
      account_id TEXT,
      current_step_order INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active', -- 'active' | 'paused' | 'completed' | 'stopped_reply' | 'stopped_converted' | 'stopped_unsubscribed' | 'failed'
      next_run_at DATETIME,
      emails_sent INTEGER DEFAULT 0,
      last_sent_at DATETIME,
      stop_reason TEXT,
      retry_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(sequence_id, email)
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_em_seq_due ON email_sequence_enrollments(status, next_run_at)');

  // 8. Smart Follow-Up Rules & Scheduled Follow-Ups
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_followup_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      scenario TEXT NOT NULL, -- 'no_reply' | 'no_action' | 'interested_lead' | 'info_requested' | 'appointment_approaching' | 'inactive_contact'
      account_id TEXT,
      delay_hours INTEGER DEFAULT 48,
      max_followups INTEGER DEFAULT 3,
      subject_template TEXT NOT NULL,
      body_template TEXT NOT NULL,
      use_ai INTEGER DEFAULT 0,
      ai_instructions TEXT,
      conditions_json TEXT DEFAULT '{}',
      stop_on_reply INTEGER DEFAULT 1,
      stop_on_converted INTEGER DEFAULT 1,
      working_hours_only INTEGER DEFAULT 1,
      is_active INTEGER DEFAULT 1,
      triggered_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 9. Event-Triggered Email Notifications
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_event_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      event_type TEXT NOT NULL, -- 'new_registration' | 'new_lead' | 'form_submission' | 'booking_confirmation' | 'payment_confirmation' | 'reminder' | 'status_update' | 'user_activity' | 'custom_event'
      account_id TEXT,
      recipient_mode TEXT DEFAULT 'contact', -- 'contact' | 'team' | 'custom'
      recipient_email TEXT,
      subject_template TEXT NOT NULL,
      body_html_template TEXT NOT NULL,
      template_id INTEGER,
      conditions_json TEXT DEFAULT '{}',
      is_enabled INTEGER DEFAULT 1,
      trigger_count INTEGER DEFAULT 0,
      last_triggered_at DATETIME,
      last_status TEXT,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 10. Tasks Converted from Emails / AI Extraction
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT,
      contact_id INTEGER,
      email_message_id INTEGER,
      priority TEXT DEFAULT 'medium', -- 'low' | 'medium' | 'high' | 'urgent'
      status TEXT DEFAULT 'open', -- 'open' | 'in_progress' | 'done'
      due_date DATETIME,
      assigned_to TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 11. Delivery Logs & Audit Logs
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_delivery_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT,
      message_row_id INTEGER,
      campaign_id INTEGER,
      sequence_id INTEGER,
      automation_id INTEGER,
      event_rule_id INTEGER,
      recipient_email TEXT NOT NULL,
      subject TEXT,
      provider TEXT,
      status TEXT NOT NULL, -- 'queued' | 'sent' | 'delivered' | 'failed' | 'bounced' | 'skipped'
      provider_message_id TEXT,
      error_message TEXT,
      metadata_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT,
      actor TEXT DEFAULT 'system',
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      details TEXT,
      status TEXT DEFAULT 'info',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  safeAlter('ALTER TABLE email_campaigns ADD COLUMN repeat_interval TEXT DEFAULT "none"');

  // Seed default responsive email client-safe templates if empty
  const tplCount = db.prepare('SELECT COUNT(*) as c FROM email_templates').get().c;
  if (tplCount === 0) {
    const insertTpl = db.prepare(`
      INSERT INTO email_templates (name, category, subject, preheader, body_html, body_text, brand_config_json, is_system)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    `);
    const brandCfg = JSON.stringify({
      primaryColor: '#4f46e5',
      backgroundColor: '#f8fafc',
      surfaceColor: '#ffffff',
      textColor: '#1e293b',
      fontFamily: 'Arial, Helvetica, sans-serif'
    });

    insertTpl.run(
      'Clean Welcome & Onboarding',
      'onboarding',
      'Welcome aboard, {{name}}!',
      'Quick steps to get started today.',
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;padding:24px 0;font-family:Arial,Helvetica,sans-serif;">
  <tr><td align="center">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;">
      <tr><td style="background-color:#4f46e5;padding:24px 32px;color:#ffffff;">
        <h1 style="margin:0;font-size:22px;line-height:28px;font-weight:bold;">Welcome to {{company}}</h1>
      </td></tr>
      <tr><td style="padding:28px 32px;color:#1e293b;font-size:15px;line-height:24px;">
        <p style="margin:0 0 16px;">Hi {{name}},</p>
        <p style="margin:0 0 16px;">Thank you for connecting with us! We are thrilled to help you get started.</p>
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0;">
          <tr><td style="background-color:#4f46e5;border-radius:6px;padding:12px 24px;">
            <a href="{{cta_url}}" style="color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;">Get Started Now</a>
          </td></tr>
        </table>
        <p style="margin:0;color:#64748b;font-size:13px;">Just hit reply if you have any questions — a real person reads every response.</p>
      </td></tr>
    </table>
  </td></tr>
</table>`,
      'Hi {{name}},\n\nWelcome! Thank you for connecting with us.\nGet started: {{cta_url}}\n\nJust reply if you have any questions.',
      brandCfg
    );

    insertTpl.run(
      'Monthly Newsletter Digest',
      'newsletter',
      'Latest highlights & updates for {{name}}',
      'Curated news, tips, and updates.',
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;padding:24px 0;font-family:Arial,Helvetica,sans-serif;">
  <tr><td align="center">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:8px;">
      <tr><td style="padding:24px 32px;border-bottom:1px solid #e2e8f0;">
        <h2 style="margin:0;color:#0f172a;font-size:20px;">Monthly Digest</h2>
      </td></tr>
      <tr><td style="padding:24px 32px;color:#334155;font-size:15px;line-height:24px;">
        <p style="margin:0 0 14px;">Hi {{name}},</p>
        <p style="margin:0 0 18px;">Here are this month's key updates and actionable takeaways tailored for {{company}}.</p>
        <hr style="border:none;border-top:1px solid #e2e8f0;margin:20px 0;" />
        <p style="margin:0 0 8px;font-weight:bold;color:#0f172a;">Feature Highlight</p>
        <p style="margin:0 0 18px;color:#475569;">Add your main story or announcement content here.</p>
      </td></tr>
    </table>
  </td></tr>
</table>`,
      'Hi {{name}},\n\nHere are this month\'s key updates and highlights.',
      brandCfg
    );

    insertTpl.run(
      'Personal Outreach / Follow-Up',
      'outreach',
      'Quick question about {{company}}',
      'Wanted to follow up briefly.',
      `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:22px;color:#1e293b;max-width:600px;">
  <p>Hi {{name}},</p>
  <p>I wanted to follow up on your inquiry and see if you had a few minutes this week to discuss how we can help {{company}}.</p>
  <p>Would Tuesday or Thursday work for a brief chat?</p>
  <p>Best regards,</p>
</div>`,
      'Hi {{name}},\n\nI wanted to follow up on your inquiry and see if you had a few minutes this week.\n\nBest regards,',
      brandCfg
    );
  }

  // Seed default event-driven email notification rules (disabled until user configures email account + enables)
  const evtCount = db.prepare('SELECT COUNT(*) as c FROM email_event_rules').get().c;
  if (evtCount === 0) {
    const insertEvt = db.prepare(`
      INSERT INTO email_event_rules (name, event_type, recipient_mode, subject_template, body_html_template, is_enabled)
      VALUES (?, ?, ?, ?, ?, 0)
    `);
    insertEvt.run(
      'New Lead Confirmation Email',
      'new_lead',
      'contact',
      'Thanks for reaching out, {{name}}!',
      '<p>Hi {{name}},</p><p>We received your inquiry from {{source}} and will get back to you shortly.</p>',
    );
    insertEvt.run(
      'Booking Confirmation Email',
      'booking_confirmation',
      'contact',
      'Your booking is confirmed — {{date}}',
      '<p>Hi {{name}},</p><p>Your appointment on <strong>{{date}}</strong> is confirmed. Reply anytime if you need to reschedule.</p>',
    );
    insertEvt.run(
      'Payment Receipt Email',
      'payment_confirmation',
      'contact',
      'Payment received — Thank you {{name}}',
      '<p>Hi {{name}},</p><p>We have received your payment of <strong>{{amount}}</strong>. Thank you for your business!</p>',
    );
  }

  // Seed default Email Preferences in settings table
  const defaults = {
    EMAIL_AI_PROVIDER: 'auto',
    EMAIL_AI_MODEL: '',
    EMAIL_AI_DEFAULT_TONE: 'professional',
    EMAIL_AI_CUSTOM_INSTRUCTIONS: '',
    EMAIL_TRACK_OPENS: '1',
    EMAIL_TRACK_CLICKS: '1',
    EMAIL_BUSINESS_HOURS_START: '09:00',
    EMAIL_BUSINESS_HOURS_END: '18:00',
    EMAIL_DEFAULT_TIMEZONE: 'UTC',
    EMAIL_DAILY_SEND_LIMIT: '500',
    EMAIL_AUTO_CREATE_CONTACTS: '1',
    EMAIL_INCLUDE_UNSUBSCRIBE_DEFAULT: '1'
  };
  for (const [k, v] of Object.entries(defaults)) {
    if (!getSetting(k)) setSetting(k, v);
  }
}

module.exports = { ensureEmailSchema };
