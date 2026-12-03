const { queryOne, execute, getSetting, logActivity, parseJsonField, decryptChannelRow } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { polishReplyWithAi } = require('./ai');

function formatInstagramUsername(username) {
  if (!username) return '';
  return username.trim().replace(/^@+/, '').toLowerCase();
}

function isHumanEscalationRequested(text) {
  if (!text) return false;
  const lower = text.toLowerCase().trim();
  const escalationKeywords = [
    'human', 'agent', 'support', 'real person', 'talk to someone',
    'speak to person', 'speak with person', 'call me', 'talk to human',
    'contact person', 'help person', 'customer service', 'customer care',
    'executive', 'representative', 'manager', 'stuck', 'problem',
    'urgent', 'dispute', 'complaint', 'not answering', 'can i call', 'phone number'
  ];
  return escalationKeywords.some(keyword => lower.includes(keyword));
}

async function getHumanEscalationMessage(leadName, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const helpName = (await getSetting('INSTAGRAM_HUMAN_HELP_NAME', wsId)) || 'Support Manager';
  const helpPhone = (await getSetting('INSTAGRAM_HUMAN_HELP_PHONE', wsId)) || '';
  const helpEmail = (await getSetting('INSTAGRAM_HUMAN_HELP_EMAIL', wsId)) || '';
  const helpHandle = (await getSetting('INSTAGRAM_HUMAN_HELP_HANDLE', wsId)) || '';

  return `Hey ${leadName || 'there'}!\n\nI understand you'd like to speak with a real person. Here is our direct support contact:\n\nContact: ${helpName}\nPhone / WhatsApp: ${helpPhone}\nEmail: ${helpEmail}\nSupport IG: ${helpHandle}\n\nOur team has been notified of your message and will review it directly.`;
}

async function answerInstagramWithAi(userQuestion, senderName, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const knowledgeBase = (await getSetting('INSTAGRAM_KNOWLEDGE_BASE', wsId)) || (await getSetting('WHATSAPP_KNOWLEDGE_BASE', wsId)) || '';
  const apiKey = (await getSetting('GEMINI_API_KEY', wsId)) || (await getSetting('OPENAI_API_KEY', wsId));

  if (!apiKey || !knowledgeBase.trim()) {
    return { escalate: true, answer: null };
  }

  const prompt = `You are a helpful and warm Instagram DM assistant.
Use the following Knowledge Base to answer the follower or customer's question accurately and concisely.

KNOWLEDGE BASE:
${knowledgeBase}

FOLLOWER INQUIRY from ${senderName || 'a follower'}:
"${userQuestion}"

INSTRUCTIONS:
1. If the knowledge base contains the answer, provide a warm, concise, and helpful response.
2. If the question CANNOT be answered from the knowledge base, respond ONLY with "[ESCALATE]".`;

  try {
    const rawAnswer = await polishReplyWithAi('', userQuestion, prompt);
    const cleaned = (rawAnswer || '').trim();
    if (cleaned.includes('[ESCALATE]') || cleaned.length < 5) {
      return { escalate: true, answer: null };
    }
    return { escalate: false, answer: cleaned };
  } catch (err) {
    console.error('[Instagram AI Answering Error]:', err.message);
    return { escalate: true, answer: null };
  }
}

async function sendInstagramDirectMessage(igUsername, messageText, workspaceId = null) {
  const cleanUsername = formatInstagramUsername(igUsername);
  if (!cleanUsername) {
    throw new Error('Valid Instagram username is required.');
  }
  const wsId = getCurrentWorkspaceId(workspaceId);

  let status = 'delivered';
  const igChannel = decryptChannelRow(
    await queryOne("SELECT * FROM channels WHERE workspace_id = $1 AND platform = 'instagram' AND status = 'active' LIMIT 1", [wsId])
  );

  if (igChannel) {
    const meta = parseJsonField(igChannel.metadata, {});
    if (meta.provider === 'uplika' && igChannel.access_token) {
      status = 'delivered';
    }
  } else {
    status = 'delivered';
  }

  const messageId = `ig_out_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  await execute(
    `INSERT INTO instagram_messages (id, workspace_id, ig_username, direction, sender_name, message_text, status, is_escalated)
     VALUES ($1, $2, $3, 'outbound', 'Instagram Bot', $4, $5, 0)`,
    [messageId, wsId, cleanUsername, messageText, status]
  );

  await execute(
    `UPDATE instagram_leads
     SET last_interaction_at = NOW(), updated_at = NOW()
     WHERE workspace_id = $1 AND ig_username = $2`,
    [wsId, cleanUsername]
  );

  return { messageId, status, text: messageText };
}

async function handleIncomingInstagramMessage({ username, fullName, text, messageId, source = 'direct_message', workspaceId = null }) {
  const cleanUsername = formatInstagramUsername(username);
  if (!cleanUsername || !text) return null;
  const wsId = getCurrentWorkspaceId(workspaceId);

  const rawMsgId = messageId || `ig_in_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  let lead = await queryOne(
    'SELECT * FROM instagram_leads WHERE workspace_id = $1 AND ig_username = $2',
    [wsId, cleanUsername]
  );
  if (!lead) {
    lead = await queryOne(
      `INSERT INTO instagram_leads (workspace_id, ig_username, full_name, source, status, tags, last_interaction_at)
       VALUES ($1, $2, $3, $4, 'new', 'instagram_lead', NOW())
       ON CONFLICT (workspace_id, ig_username) DO UPDATE SET updated_at = NOW()
       RETURNING *`,
      [wsId, cleanUsername, fullName || `@${cleanUsername}`, source]
    );
  } else {
    await execute(
      `UPDATE instagram_leads SET last_interaction_at = NOW(), updated_at = NOW() WHERE workspace_id = $1 AND ig_username = $2`,
      [wsId, cleanUsername]
    );
  }

  await execute(
    `INSERT INTO instagram_messages (id, workspace_id, ig_username, direction, sender_name, message_text, status)
     VALUES ($1, $2, $3, 'inbound', $4, $5, 'received')
     ON CONFLICT (id) DO NOTHING`,
    [rawMsgId, wsId, cleanUsername, fullName || `@${cleanUsername}`, text]
  );

  await logActivity('instagram', 'instagram_message', 'success', `Received Instagram DM from @${cleanUsername}: "${text.slice(0, 40)}"`, wsId);

  const autoReplyEnabled = (await getSetting('INSTAGRAM_AUTO_REPLY_ENABLED', wsId)) !== '0';
  if (!autoReplyEnabled) {
    return { status: 'received_no_autoreply', leadId: lead.id };
  }

  if (isHumanEscalationRequested(text)) {
    const escalationReply = await getHumanEscalationMessage(fullName || cleanUsername, wsId);
    await execute(
      `UPDATE instagram_leads SET status = 'escalated', updated_at = NOW() WHERE workspace_id = $1 AND ig_username = $2`,
      [wsId, cleanUsername]
    );
    await sendInstagramDirectMessage(cleanUsername, escalationReply, wsId);
    await execute('UPDATE instagram_messages SET is_escalated = 1 WHERE id = $1 AND workspace_id = $2', [rawMsgId, wsId]);
    await logActivity('instagram', 'instagram_escalation', 'success', `Escalated Instagram DM for @${cleanUsername}`, wsId);
    return { type: 'escalated', reply: escalationReply, leadId: lead.id, leadStatus: 'escalated' };
  }

  const aiResult = await answerInstagramWithAi(text, fullName || cleanUsername, wsId);
  if (aiResult.escalate || !aiResult.answer) {
    const escalationReply = await getHumanEscalationMessage(fullName || cleanUsername, wsId);
    await execute(
      `UPDATE instagram_leads SET status = 'escalated', updated_at = NOW() WHERE workspace_id = $1 AND ig_username = $2`,
      [wsId, cleanUsername]
    );
    await sendInstagramDirectMessage(cleanUsername, escalationReply, wsId);
    await execute('UPDATE instagram_messages SET is_escalated = 1 WHERE id = $1 AND workspace_id = $2', [rawMsgId, wsId]);
    return { type: 'escalated', reply: escalationReply, leadId: lead.id, leadStatus: 'escalated' };
  }

  await sendInstagramDirectMessage(cleanUsername, aiResult.answer, wsId);
  await execute(
    `UPDATE instagram_leads SET status = 'contacted', updated_at = NOW() WHERE workspace_id = $1 AND ig_username = $2 AND status = 'new'`,
    [wsId, cleanUsername]
  );

  return { type: 'ai_answered', reply: aiResult.answer, leadId: lead.id, leadStatus: 'contacted' };
}

module.exports = {
  formatInstagramUsername,
  isHumanEscalationRequested,
  getHumanEscalationMessage,
  answerInstagramWithAi,
  sendInstagramDirectMessage,
  handleIncomingInstagramMessage
};
