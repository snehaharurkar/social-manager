const { queryOne, execute, getSetting, setSetting } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');

const seededEmailWorkspaces = new Set();

/**
 * Seeds default email templates, notification rules, and email preferences per workspace.
 * PostgreSQL DDL lives cleanly in versioned SQL migrations.
 */
async function ensureEmailSchema(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  if (seededEmailWorkspaces.has(wsId)) return;

  try {
    const tplRow = await queryOne('SELECT COUNT(*)::int AS c FROM email_templates WHERE workspace_id = $1', [wsId]);
    if (Number(tplRow?.c || 0) === 0) {
      const brandCfg = JSON.stringify({
        primaryColor: '#4f46e5',
        backgroundColor: '#f8fafc',
        surfaceColor: '#ffffff',
        textColor: '#1e293b',
        fontFamily: 'Arial, Helvetica, sans-serif'
      });
      const insertSql = `
        INSERT INTO email_templates (workspace_id, name, category, subject, preheader, body_html, body_text, brand_config_json, is_system)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 1)
      `;
      await execute(insertSql, [
        wsId,
        'Clean Welcome & Onboarding',
        'onboarding',
        'Welcome aboard, {{name}}!',
        'Quick steps to get started today.',
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;padding:24px 0;font-family:Arial,Helvetica,sans-serif;"><tr><td align="center"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;"><tr><td style="background-color:#4f46e5;padding:24px 32px;color:#ffffff;"><h1 style="margin:0;font-size:22px;line-height:28px;font-weight:bold;">Welcome to {{company}}</h1></td></tr><tr><td style="padding:28px 32px;color:#1e293b;font-size:15px;line-height:24px;"><p style="margin:0 0 16px;">Hi {{name}},</p><p style="margin:0 0 16px;">Thank you for connecting with us! We are thrilled to help you get started.</p></td></tr></table></td></tr></table>`,
        'Hi {{name}},\n\nWelcome! Thank you for connecting with us.',
        brandCfg
      ]);
      await execute(insertSql, [
        wsId,
        'Monthly Newsletter Digest',
        'newsletter',
        'Latest highlights & updates for {{name}}',
        'Curated news, tips, and updates.',
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;padding:24px 0;font-family:Arial,Helvetica,sans-serif;"><tr><td align="center"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:8px;"><tr><td style="padding:24px 32px;border-bottom:1px solid #e2e8f0;"><h2 style="margin:0;color:#0f172a;font-size:20px;">Monthly Digest</h2></td></tr><tr><td style="padding:24px 32px;color:#334155;font-size:15px;line-height:24px;"><p style="margin:0 0 14px;">Hi {{name}},</p><p style="margin:0 0 18px;">Here are this month's key updates tailored for {{company}}.</p></td></tr></table></td></tr></table>`,
        'Hi {{name}},\n\nHere are this month\'s key updates and highlights.',
        brandCfg
      ]);
      await execute(insertSql, [
        wsId,
        'Personal Outreach / Follow-Up',
        'outreach',
        'Quick question about {{company}}',
        'Wanted to follow up briefly.',
        `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:22px;color:#1e293b;max-width:600px;"><p>Hi {{name}},</p><p>I wanted to follow up on your inquiry and see if you had a few minutes this week to discuss how we can help {{company}}.</p><p>Best regards,</p></div>`,
        'Hi {{name}},\n\nI wanted to follow up on your inquiry.\n\nBest regards,',
        brandCfg
      ]);
    }

    const evtRow = await queryOne('SELECT COUNT(*)::int AS c FROM email_event_rules WHERE workspace_id = $1', [wsId]);
    if (Number(evtRow?.c || 0) === 0) {
      const insertEvt = `
        INSERT INTO email_event_rules (workspace_id, name, event_type, recipient_mode, subject_template, body_html_template, is_enabled)
        VALUES ($1, $2, $3, $4, $5, $6, 0)
      `;
      await execute(insertEvt, [wsId, 'New Lead Confirmation Email', 'new_lead', 'contact', 'Thanks for reaching out, {{name}}!', '<p>Hi {{name}},</p><p>We received your inquiry from {{source}} and will get back to you shortly.</p>']);
      await execute(insertEvt, [wsId, 'Booking Confirmation Email', 'booking_confirmation', 'contact', 'Your booking is confirmed — {{date}}', '<p>Hi {{name}},</p><p>Your appointment on <strong>{{date}}</strong> is confirmed.</p>']);
      await execute(insertEvt, [wsId, 'Payment Receipt Email', 'payment_confirmation', 'contact', 'Payment received — Thank you {{name}}', '<p>Hi {{name}},</p><p>We have received your payment of <strong>{{amount}}</strong>.</p>']);
    }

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
      if (!(await getSetting(k, wsId))) {
        await setSetting(k, v, wsId);
      }
    }

    seededEmailWorkspaces.add(wsId);
  } catch (err) {
    console.warn('[EmailSchema] Seed warning:', err.message);
  }
}

module.exports = { ensureEmailSchema };
