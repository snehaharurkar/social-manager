const express = require('express');
const router = express.Router();
const { query, queryOne, execute, logActivity } = require('../db');

function mapToPipelineStage(status) {
  if (!status) return 'new';
  const s = status.toLowerCase();
  if (['interested', 'qualified'].includes(s)) return 'interested';
  if (['needs_follow_up', 'contacted', 'engaged'].includes(s)) return 'contacted';
  if (['customer', 'converted', 'closed'].includes(s)) return 'converted';
  if (['not_interested', 'busy', 'no_answer', 'cancelled'].includes(s)) return 'lost';
  return 'new';
}

function calculateLeadScore(data) {
  let score = 20;
  const s = (data.status || '').toLowerCase();
  if (['interested', 'qualified'].includes(s)) score += 45;
  if (['contacted', 'engaged', 'needs_follow_up'].includes(s)) score += 25;
  if (['customer', 'converted'].includes(s)) score += 60;
  if (['not_interested'].includes(s)) score -= 15;
  if (data.interest && data.interest.toLowerCase().includes('guitar')) score += 15;
  if (data.tags && data.tags.toLowerCase().includes('pricing')) score += 20;
  return Math.min(Math.max(score, 5), 100);
}

function normalizeCallingLead(row) {
  const isManual = (row.campaign_title || '').includes('Manual') || (row.notes || '').toLowerCase().includes('manual');
  return {
    id: String(row.id),
    original_id: row.id,
    platform: isManual ? 'manual' : 'calling',
    name: row.name || 'Anonymous Lead',
    identifier: row.phone_number,
    contact_details: row.phone_number,
    email: row.email || null,
    source: isManual ? 'Manual entry' : (row.campaign_title || 'AI Calling'),
    stage: mapToPipelineStage(row.call_status),
    status: row.call_status,
    interest: row.interest || 'Inquiry',
    tags: row.interest ? [row.interest, isManual ? 'manual' : 'calling'] : [isManual ? 'manual' : 'calling'],
    notes: row.notes || row.call_transcript || '',
    score: calculateLeadScore({ status: row.call_status, interest: row.interest, transcript: row.call_transcript }),
    follow_up_date: row.follow_up_date || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function normalizeWhatsAppLead(row) {
  const baseTags = row.tags ? row.tags.split(',').map(t => t.trim()).filter(Boolean) : ['whatsapp'];
  if (row.lead_quality && !baseTags.includes(row.lead_quality)) baseTags.push(row.lead_quality);
  return {
    id: `wa_${row.id}`,
    original_id: row.id,
    account_id: row.account_id || '',
    platform: 'whatsapp',
    name: row.name || `WhatsApp User (${row.phone_number})`,
    identifier: row.phone_number,
    contact_details: row.phone_number,
    email: row.email || null,
    location: row.location || null,
    source: row.source || 'WhatsApp Inbound',
    stage: mapToPipelineStage(row.status),
    status: row.status,
    lead_quality: row.lead_quality || 'warm',
    intent: row.intent || null,
    budget: row.budget || null,
    requirements: row.requirements || null,
    urgency: row.urgency || null,
    interest: row.intent || row.requirements || 'WhatsApp Chat',
    tags: baseTags,
    notes: [row.notes, row.ai_last_summary].filter(Boolean).join('\n'),
    score: row.lead_score || calculateLeadScore({ status: row.status, tags: row.tags }),
    follow_up_date: null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function normalizeInstagramLead(row) {
  return {
    id: `ig_${row.id}`,
    original_id: row.id,
    platform: 'instagram',
    name: row.full_name || `@${row.ig_username}`,
    identifier: `@${row.ig_username}`,
    contact_details: `@${row.ig_username}`,
    email: null,
    source: row.source || 'Instagram Direct',
    stage: mapToPipelineStage(row.status),
    status: row.status,
    interest: 'Instagram DM',
    tags: row.tags ? row.tags.split(',').map(t => t.trim()) : ['instagram'],
    notes: row.notes || '',
    score: calculateLeadScore({ status: row.status, tags: row.tags }),
    follow_up_date: null,
    created_at: row.created_at,
    updated_at: row.updated_at || row.created_at
  };
}

function normalizeTelegramLead(row) {
  const name = [row.first_name, row.last_name].filter(Boolean).join(' ') || (row.username ? `@${row.username}` : `Chat ${row.chat_id}`);
  return {
    id: `tg_${row.id}`,
    original_id: row.id,
    platform: 'telegram',
    name,
    identifier: row.username ? `@${row.username}` : row.chat_id,
    contact_details: row.username ? `@${row.username}` : row.chat_id,
    email: null,
    source: row.source || 'Telegram Bot',
    stage: mapToPipelineStage(row.status),
    status: row.status,
    interest: 'Telegram Inquiry',
    tags: row.tags ? row.tags.split(',').map(t => t.trim()) : ['telegram'],
    notes: row.notes || '',
    score: calculateLeadScore({ status: row.status, tags: row.tags }),
    follow_up_date: null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

router.get('/leads', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { platform = 'all', stage = 'all', search = '', limit = 500 } = req.query;
    const lim = Math.min(2000, Math.max(1, Number(limit) || 500));
    let unifiedLeads = [];

    if (platform === 'all' || platform === 'calling' || platform === 'manual') {
      const callingRows = await query(
        `SELECT l.*, c.title AS campaign_title
         FROM calling_leads l
         LEFT JOIN calling_campaigns c ON l.campaign_id = c.id AND c.workspace_id = l.workspace_id
         WHERE l.workspace_id = $1
         ORDER BY l.id DESC LIMIT $2`,
        [wsId, lim]
      );
      const normalizedCalling = callingRows.map(normalizeCallingLead);
      if (platform === 'manual') unifiedLeads.push(...normalizedCalling.filter(l => l.platform === 'manual'));
      else if (platform === 'calling') unifiedLeads.push(...normalizedCalling.filter(l => l.platform === 'calling'));
      else unifiedLeads.push(...normalizedCalling);
    }

    if (platform === 'all' || platform === 'whatsapp') {
      const waRows = await query('SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 ORDER BY id DESC LIMIT $2', [wsId, lim]);
      unifiedLeads.push(...waRows.map(normalizeWhatsAppLead));
    }

    if (platform === 'all' || platform === 'instagram') {
      const igRows = await query('SELECT * FROM instagram_leads WHERE workspace_id = $1 ORDER BY id DESC LIMIT $2', [wsId, lim]);
      unifiedLeads.push(...igRows.map(normalizeInstagramLead));
    }

    if (platform === 'all' || platform === 'telegram') {
      const tgRows = await query('SELECT * FROM telegram_leads WHERE workspace_id = $1 ORDER BY id DESC LIMIT $2', [wsId, lim]);
      unifiedLeads.push(...tgRows.map(normalizeTelegramLead));
    }

    if (platform === 'all' || platform === 'facebook') {
      const fbLinks = await query(
        `SELECT cll.*, cc.participant_name, cc.participant_username, sc.comment_text, sc.author_name, sc.platform_comment_id
         FROM comment_lead_links cll
         LEFT JOIN comment_conversations cc ON cc.id = cll.conversation_id AND cc.workspace_id = cll.workspace_id
         LEFT JOIN social_comments sc ON sc.id = cll.last_comment_id AND sc.workspace_id = cll.workspace_id
         WHERE cll.workspace_id = $1 AND cll.platform = 'facebook'
         ORDER BY cll.updated_at DESC LIMIT $2`,
        [wsId, lim]
      ).catch(() => []);
      unifiedLeads.push(...fbLinks.map(l => ({
        id: `fb_cl_${l.id}`,
        original_id: l.id,
        platform: 'facebook',
        name: l.participant_name || l.author_name || 'Facebook Commenter',
        identifier: l.participant_username ? `@${l.participant_username}` : (l.participant_name || l.participant_key),
        contact_details: l.participant_username ? `@${l.participant_username}` : 'Facebook Page Comment',
        email: null,
        source: 'Facebook Comment',
        stage: mapToPipelineStage(l.qualification_status),
        status: l.qualification_status,
        interest: l.intent || 'Facebook Comment Inquiry',
        tags: ['facebook', 'comment', 'ai-qualified'],
        notes: l.follow_up_notes || l.comment_text || '',
        score: l.lead_score || 65,
        follow_up_date: null,
        created_at: l.created_at,
        updated_at: l.updated_at
      })));
    }

    if (platform === 'all' || platform === 'youtube') {
      const ytLinks = await query(
        `SELECT cll.*, cc.participant_name, cc.participant_username, sc.comment_text, sc.author_name, sc.platform_comment_id
         FROM comment_lead_links cll
         LEFT JOIN comment_conversations cc ON cc.id = cll.conversation_id AND cc.workspace_id = cll.workspace_id
         LEFT JOIN social_comments sc ON sc.id = cll.last_comment_id AND sc.workspace_id = cll.workspace_id
         WHERE cll.workspace_id = $1 AND cll.platform = 'youtube'
         ORDER BY cll.updated_at DESC LIMIT $2`,
        [wsId, lim]
      ).catch(() => []);
      const linkedPlatformIds = new Set(ytLinks.map(l => l.platform_comment_id).filter(Boolean));

      unifiedLeads.push(...ytLinks.map(l => ({
        id: `yt_cl_${l.id}`,
        original_id: l.id,
        platform: 'youtube',
        name: l.participant_name || l.author_name || 'YouTube Inquirer',
        identifier: l.participant_username ? `@${l.participant_username}` : (l.participant_name || l.participant_key),
        contact_details: l.participant_username ? `@${l.participant_username}` : 'YouTube Commenter',
        email: null,
        source: 'YouTube Comment',
        stage: mapToPipelineStage(l.qualification_status),
        status: l.qualification_status,
        interest: l.intent || 'YouTube Comment Inquiry',
        tags: ['youtube', 'comment', 'ai-qualified'],
        notes: l.follow_up_notes || l.comment_text || '',
        score: l.lead_score || 65,
        follow_up_date: null,
        created_at: l.created_at,
        updated_at: l.updated_at
      })));

      const ytComments = await query(
        `SELECT * FROM comments
         WHERE workspace_id = $1 AND platform = 'youtube' AND (
           text ILIKE '%phone%' OR text ILIKE '%call%' OR text ILIKE '%class%' OR text ILIKE '%lesson%' OR
           text ILIKE '%fees%' OR text ILIKE '%price%' OR text ILIKE '%whatsapp%' OR text ILIKE '%contact%' OR text ILIKE '%learn%'
         )
         ORDER BY created_at DESC LIMIT $2`,
        [wsId, lim]
      );
      unifiedLeads.push(...ytComments.filter(c => !linkedPlatformIds.has(c.id)).map(c => ({
        id: `yt_${c.id}`,
        original_id: c.id,
        platform: 'youtube',
        name: c.author_name || 'YouTube Inquirer',
        identifier: c.author_name || `@user_${c.id}`,
        contact_details: c.author_name || 'YouTube Commenter',
        email: null,
        source: 'YouTube',
        stage: c.replied ? 'contacted' : 'new',
        status: c.replied ? 'contacted' : 'new',
        interest: c.text ? (c.text.slice(0, 50) + '...') : 'YouTube Comment Inquiry',
        tags: ['youtube', 'video'],
        notes: c.text || '',
        score: 45,
        follow_up_date: null,
        created_at: c.published_at || c.created_at || new Date().toISOString(),
        updated_at: c.created_at || new Date().toISOString()
      })));
    }

    unifiedLeads.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    if (stage !== 'all') unifiedLeads = unifiedLeads.filter(l => l.stage === stage);
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      unifiedLeads = unifiedLeads.filter(l =>
        (l.name && l.name.toLowerCase().includes(q)) ||
        (l.identifier && l.identifier.toLowerCase().includes(q)) ||
        (l.source && l.source.toLowerCase().includes(q)) ||
        (l.interest && l.interest.toLowerCase().includes(q)) ||
        (l.notes && l.notes.toLowerCase().includes(q))
      );
    }

    res.json({ success: true, total: unifiedLeads.length, leads: unifiedLeads });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/stats', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const manualCamp = await queryOne("SELECT id FROM calling_campaigns WHERE workspace_id = $1 AND title ILIKE '%Manual%' LIMIT 1", [wsId]);
    let manualCount = 0;
    let callingCount = 0;

    if (manualCamp) {
      manualCount = (await queryOne("SELECT COUNT(*)::int AS c FROM calling_leads WHERE workspace_id = $1 AND (campaign_id = $2 OR notes ILIKE '%manual%')", [wsId, manualCamp.id]))?.c || 0;
      callingCount = (await queryOne("SELECT COUNT(*)::int AS c FROM calling_leads WHERE workspace_id = $1 AND (campaign_id IS DISTINCT FROM $2 AND (notes IS NULL OR notes NOT ILIKE '%manual%'))", [wsId, manualCamp.id]))?.c || 0;
    } else {
      manualCount = (await queryOne("SELECT COUNT(*)::int AS c FROM calling_leads WHERE workspace_id = $1 AND notes ILIKE '%manual%'", [wsId]))?.c || 0;
      callingCount = (await queryOne("SELECT COUNT(*)::int AS c FROM calling_leads WHERE workspace_id = $1 AND (notes IS NULL OR notes NOT ILIKE '%manual%')", [wsId]))?.c || 0;
    }

    const waCount = (await queryOne('SELECT COUNT(*)::int AS c FROM whatsapp_contacts WHERE workspace_id = $1', [wsId]))?.c || 0;
    const igCount = (await queryOne('SELECT COUNT(*)::int AS c FROM instagram_leads WHERE workspace_id = $1', [wsId]))?.c || 0;
    const tgCount = (await queryOne('SELECT COUNT(*)::int AS c FROM telegram_leads WHERE workspace_id = $1', [wsId]))?.c || 0;
    const ytCount = (await queryOne(
      `SELECT COUNT(*)::int AS c FROM comments
       WHERE workspace_id = $1 AND platform = 'youtube' AND (
         text ILIKE '%phone%' OR text ILIKE '%call%' OR text ILIKE '%class%' OR text ILIKE '%lesson%' OR
         text ILIKE '%fees%' OR text ILIKE '%whatsapp%' OR text ILIKE '%contact%'
       )`,
      [wsId]
    ))?.c || 0;

    const totalLeads = callingCount + manualCount + waCount + igCount + tgCount + ytCount;
    const stages = { new: 0, contacted: 0, interested: 0, qualified: 0, converted: 0, lost: 0 };

    for (const row of await query('SELECT call_status, COUNT(*)::int AS cnt FROM calling_leads WHERE workspace_id = $1 GROUP BY call_status', [wsId])) {
      const stage = mapToPipelineStage(row.call_status);
      stages[stage] = (stages[stage] || 0) + row.cnt;
    }
    for (const row of await query('SELECT status, COUNT(*)::int AS cnt FROM whatsapp_contacts WHERE workspace_id = $1 GROUP BY status', [wsId])) {
      const stage = mapToPipelineStage(row.status);
      stages[stage] = (stages[stage] || 0) + row.cnt;
    }
    for (const row of await query('SELECT status, COUNT(*)::int AS cnt FROM instagram_leads WHERE workspace_id = $1 GROUP BY status', [wsId])) {
      const stage = mapToPipelineStage(row.status);
      stages[stage] = (stages[stage] || 0) + row.cnt;
    }
    for (const row of await query('SELECT status, COUNT(*)::int AS cnt FROM telegram_leads WHERE workspace_id = $1 GROUP BY status', [wsId])) {
      const stage = mapToPipelineStage(row.status);
      stages[stage] = (stages[stage] || 0) + row.cnt;
    }

    res.json({
      success: true,
      totalLeads,
      byPlatform: { all: totalLeads, calling: callingCount, instagram: igCount, whatsapp: waCount, telegram: tgCount, youtube: ytCount, manual: manualCount, website: 0 },
      byStage: stages
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/leads/:platform/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { platform, id } = req.params;
    const { stage, status, notes, tags, follow_up_date } = req.body;
    const rawId = Number(id.replace(/^(wa_|ig_|tg_)/, ''));

    if (platform === 'calling') {
      const newStatus = status || (stage === 'interested' ? 'interested' : stage === 'contacted' ? 'needs_follow_up' : stage === 'converted' ? 'completed' : 'pending');
      await execute(
        `UPDATE calling_leads SET call_status = COALESCE($1, call_status), notes = COALESCE($2, notes), follow_up_date = COALESCE($3, follow_up_date), updated_at = NOW() WHERE id = $4 AND workspace_id = $5`,
        [newStatus, notes ?? null, follow_up_date ?? null, rawId, wsId]
      );
    } else if (platform === 'whatsapp') {
      const newStatus = status || (stage === 'interested' ? 'engaged' : stage === 'contacted' ? 'contacted' : stage === 'converted' ? 'closed' : 'new');
      await execute(
        `UPDATE whatsapp_contacts SET status = COALESCE($1, status), notes = COALESCE($2, notes), tags = COALESCE($3, tags), updated_at = NOW() WHERE id = $4 AND workspace_id = $5`,
        [newStatus, notes ?? null, tags ?? null, rawId, wsId]
      );
    } else if (platform === 'instagram') {
      const newStatus = status || (stage === 'interested' ? 'qualified' : stage === 'contacted' ? 'contacted' : stage === 'converted' ? 'customer' : 'new');
      await execute(
        `UPDATE instagram_leads SET status = COALESCE($1, status), notes = COALESCE($2, notes), tags = COALESCE($3, tags), updated_at = NOW() WHERE id = $4 AND workspace_id = $5`,
        [newStatus, notes ?? null, tags ?? null, rawId, wsId]
      );
    } else if (platform === 'telegram') {
      const newStatus = status || (stage === 'interested' ? 'qualified' : stage === 'contacted' ? 'contacted' : stage === 'converted' ? 'customer' : 'new');
      await execute(
        `UPDATE telegram_leads SET status = COALESCE($1, status), notes = COALESCE($2, notes), tags = COALESCE($3, tags), updated_at = NOW() WHERE id = $4 AND workspace_id = $5`,
        [newStatus, notes ?? null, tags ?? null, rawId, wsId]
      );
    }

    await logActivity('crm', 'lead_updated', 'success', `Updated lead ${id} on platform ${platform}`, wsId);
    res.json({ success: true, message: 'Lead updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/leads/:platform/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { platform, id } = req.params;
    const rawId = Number(id.replace(/^(wa_|ig_|tg_)/, ''));

    if (platform === 'calling') await execute('DELETE FROM calling_leads WHERE id = $1 AND workspace_id = $2', [rawId, wsId]);
    else if (platform === 'whatsapp') await execute('DELETE FROM whatsapp_contacts WHERE id = $1 AND workspace_id = $2', [rawId, wsId]);
    else if (platform === 'instagram') await execute('DELETE FROM instagram_leads WHERE id = $1 AND workspace_id = $2', [rawId, wsId]);
    else if (platform === 'telegram') await execute('DELETE FROM telegram_leads WHERE id = $1 AND workspace_id = $2', [rawId, wsId]);

    await logActivity('crm', 'lead_deleted', 'success', `Deleted lead ${id} from platform ${platform}`, wsId);
    res.json({ success: true, message: 'Lead deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/export', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const calling = (await query('SELECT * FROM calling_leads WHERE workspace_id = $1', [wsId])).map(normalizeCallingLead);
    const wa = (await query('SELECT * FROM whatsapp_contacts WHERE workspace_id = $1', [wsId])).map(normalizeWhatsAppLead);
    const ig = (await query('SELECT * FROM instagram_leads WHERE workspace_id = $1', [wsId])).map(normalizeInstagramLead);
    const tg = (await query('SELECT * FROM telegram_leads WHERE workspace_id = $1', [wsId])).map(normalizeTelegramLead);
    const all = [...calling, ...wa, ...ig, ...tg];

    let csv = 'ID,Platform,Name,Contact,Stage,Status,Interest,Score,Notes,Created At\n';
    for (const l of all) {
      const cleanNotes = (l.notes || '').replace(/"/g, '""').replace(/\n/g, ' ');
      csv += `"${l.id}","${l.platform}","${l.name}","${l.identifier}","${l.stage}","${l.status}","${l.interest || ''}",${l.score},"${cleanNotes}","${l.created_at}"\n`;
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="social_manager_crm_leads.csv"');
    res.send(csv);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
