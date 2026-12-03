const express = require('express');
const router = express.Router();
const { query } = require('../db');
const { runAiTask, getAvailableAiProviders } = require('../services/ai');
const { detectPromptInjection, guardAiOutput } = require('../services/promptGuard');

router.post('/chat', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { prompt } = req.body;
    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ success: false, error: 'User prompt is required' });
    }

    const injectionCheck = detectPromptInjection(prompt);
    if (injectionCheck.severity === 'high') {
      return res.json({
        success: true,
        blocked: true,
        securityAlert: injectionCheck.reasons,
        reply: 'Security Policy: I detected a prompt-override or credential-exfiltration pattern and refused that request. Please ask a standard SocialManager operations question instead.'
      });
    }

    const q = prompt.trim().toLowerCase();

    const activeChannels = await query('SELECT platform, display_name, status FROM channels WHERE workspace_id = $1', [wsId]);
    const pendingPosts = await query("SELECT title, platform, scheduled_at FROM scheduled_posts WHERE workspace_id = $1 AND status = 'pending' ORDER BY scheduled_at ASC LIMIT 5", [wsId]);
    const failedPosts = await query("SELECT title, platform, error_message FROM scheduled_posts WHERE workspace_id = $1 AND status = 'failed' ORDER BY id DESC LIMIT 5", [wsId]);
    const unrepliedComments = await query('SELECT author_name, platform, text, post_title FROM comments WHERE workspace_id = $1 AND replied = 0 ORDER BY id DESC LIMIT 5', [wsId]);
    const hotLeads = await query("SELECT name, phone_number, interest, call_status FROM calling_leads WHERE workspace_id = $1 AND call_status IN ('interested', 'needs_follow_up') ORDER BY id DESC LIMIT 5", [wsId]);
    const activeRules = await query('SELECT name, platform, match_count FROM rules WHERE workspace_id = $1 AND is_active = 1 LIMIT 5', [wsId]);
    const recentErrors = await query("SELECT event_type, platform, details, created_at FROM activity_logs WHERE workspace_id = $1 AND status = 'failed' ORDER BY id DESC LIMIT 5", [wsId]);

    const systemContext = `
REAL SYSTEM STATE:
- Connected Channels: ${activeChannels.map(c => `${c.display_name} (${c.platform})`).join(', ') || 'None connected'}
- Pending Posts in Queue: ${pendingPosts.length} post(s) ${pendingPosts.map(p => `[${p.platform}] "${p.title}" at ${p.scheduled_at}`).join(', ')}
- Failed Posts: ${failedPosts.length} post(s) ${failedPosts.map(p => `[${p.platform}] "${p.title}" (Reason: ${p.error_message || 'Unknown'})`).join(', ')}
- Unanswered Comments: ${unrepliedComments.length} comment(s) ${unrepliedComments.map(c => `From ${c.author_name} on ${c.platform}: "${c.text}"`).join('; ')}
- High-Intent / Follow-Up Leads: ${hotLeads.length} lead(s) ${hotLeads.map(l => `${l.name} (${l.interest || 'Inquiry'}) - Status: ${l.call_status}`).join(', ')}
- Active Automations: ${activeRules.length} rule(s) (${activeRules.map(r => r.name).join(', ')})
- Recent System Errors: ${recentErrors.length === 0 ? 'None' : recentErrors.map(e => `[${e.platform}] ${e.details}`).join(', ')}
`;

    let reply = '';
    let aiMetadata = null;
    const providers = await getAvailableAiProviders(wsId);

    if (providers.anyConfigured) {
      try {
        const aiRes = await runAiTask({
          workspaceId: wsId,
          taskType: 'copilot_chat',
          templateName: 'copilot_ops',
          workspaceContext: systemContext,
          userMessage: prompt,
          temperature: 0.4,
          maxTokens: 600,
          throwOnBudgetError: false
        });
        if (aiRes?.status === 'blocked') {
          return res.json({
            success: true,
            blocked: true,
            securityAlert: aiRes.metadata?.injection?.reasons || [],
            reply: 'Security Policy: I detected a prompt-override or credential-exfiltration pattern and refused that request. Please ask a standard SocialManager operations question instead.'
          });
        }
        if (aiRes?.status === 'ok' && aiRes.reply) {
          reply = guardAiOutput(aiRes.reply);
          aiMetadata = { provider: aiRes.provider, model: aiRes.model, usage: aiRes.usage };
        }
      } catch (err) {
        console.warn('Copilot LLM generation error, falling back to deterministic answer:', err.message);
      }
    }

    if (!reply) {
      if (q.includes('failed') || q.includes('error') || q.includes('issue')) {
        if (failedPosts.length > 0) {
          reply = `Found ${failedPosts.length} failed post(s):\n` +
            failedPosts.map(p => `• **${p.title || 'Untitled Post'}** (${p.platform.toUpperCase()}): ${p.error_message || 'Unknown network error'}`).join('\n');
        } else if (recentErrors.length > 0) {
          reply = `No failed posts, but found ${recentErrors.length} recent system alert(s):\n` +
            recentErrors.map(e => `• **${e.event_type}** (${e.platform}): ${e.details}`).join('\n');
        } else {
          reply = `All systems are healthy! Zero failed posts and zero system errors detected in the current activity log.`;
        }
      } else if (q.includes('comment') || q.includes('inbox') || q.includes('unanswered') || q.includes('unread')) {
        reply = unrepliedComments.length > 0
          ? `You have ${unrepliedComments.length} unanswered comment(s):\n` + unrepliedComments.map(c => `• **${c.author_name}** on ${c.platform.toUpperCase()}: "${c.text}"`).join('\n')
          : `Great news! There are currently no unanswered comments waiting in your inbox.`;
      } else if (q.includes('lead') || q.includes('interested') || q.includes('crm')) {
        reply = hotLeads.length > 0
          ? `Here are your most recent high-intent leads:\n` + hotLeads.map(l => `• **${l.name}** (${l.phone_number}) - ${l.call_status}`).join('\n')
          : `No active high-intent leads found right now.`;
      } else if (q.includes('today') || q.includes('summary') || q.includes('overview') || q.includes('status')) {
        reply = `**Workspace Operations Summary**:\n` +
          `• **Connected Accounts**: ${activeChannels.length} active\n` +
          `• **Scheduled Posts**: ${pendingPosts.length} pending in queue\n` +
          `• **Failed Posts**: ${failedPosts.length}\n` +
          `• **Unanswered Comments**: ${unrepliedComments.length}\n` +
          `• **Active Automations**: ${activeRules.length} rules live\n` +
          `• **High-Intent Leads**: ${hotLeads.length} leads requiring attention.`;
      } else {
        reply = `Here is what I found in your workspace:\n• ${pendingPosts.length} post(s) queued.\n• ${unrepliedComments.length} comment(s) awaiting replies.\n• ${hotLeads.length} high-intent lead(s).`;
      }
    }

    res.json({
      success: true,
      reply,
      aiMetadata,
      groundedData: {
        activeChannelsCount: activeChannels.length,
        pendingPostsCount: pendingPosts.length,
        failedPostsCount: failedPosts.length,
        unrepliedCommentsCount: unrepliedComments.length,
        hotLeadsCount: hotLeads.length
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
