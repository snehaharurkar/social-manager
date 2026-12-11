const VapiProvider = require('./vapiProvider');
const RetellProvider = require('./retellProvider');
const OmniDimensionProvider = require('./omniDimensionProvider');
const { queryOne, getSetting, setSetting, logActivity } = require('../../db');
const { getCurrentWorkspaceId } = require('../requestContext');
const { isMaskedPlaceholder } = require('../cryptoVault');
const { formatPhoneNumber, isNumberSuppressed } = require('../vapi');
const { assertSafeTargetUrl } = require('../ssrfGuard');

class ProviderManager {
  constructor() {
    this.providers = {
      vapi: new VapiProvider(),
      retell: new RetellProvider(),
      omnidimension: new OmniDimensionProvider()
    };
  }

  /**
   * Get the ID of the currently active default calling provider.
   * @returns {string} 'vapi' | 'retell' | 'omnidimension'
   */
  async getActiveProviderId(workspaceId = null) {
    const wsId = getCurrentWorkspaceId(workspaceId);
    const active = await getSetting('ACTIVE_CALLING_PROVIDER', wsId);
    if (active && this.providers[active.toLowerCase()]) {
      return active.toLowerCase();
    }
    return 'vapi';
  }

  /**
   * Set the active default calling provider.
   * @param {string} providerId
   */
  async setActiveProviderId(providerId, workspaceId = null) {
    const wsId = getCurrentWorkspaceId(workspaceId);
    const id = String(providerId || '').toLowerCase();
    if (!this.providers[id]) {
      throw new Error(`Unsupported calling provider: ${providerId}. Supported: ${Object.keys(this.providers).join(', ')}`);
    }
    await setSetting('ACTIVE_CALLING_PROVIDER', id, wsId);
    await logActivity('calling', 'provider_switched', 'success', `Switched active calling provider to ${this.providers[id].name}`, wsId);
    return { success: true, activeProvider: id, name: this.providers[id].name };
  }

  /**
   * Resolve a provider instance by ID, or fallback to the active provider.
   * @param {string} [providerId]
   */
  async getProvider(providerId, workspaceId = null) {
    if (providerId && this.providers[providerId.toLowerCase()]) {
      return this.providers[providerId.toLowerCase()];
    }
    const activeId = await this.getActiveProviderId(workspaceId);
    return this.providers[activeId] || this.providers.vapi;
  }

  /**
   * Get diagnostic and configuration state for all registered providers.
   */
  async listProviders(workspaceId = null) {
    const wsId = getCurrentWorkspaceId(workspaceId);
    const activeId = await this.getActiveProviderId(wsId);
    const result = [];

    for (const [id, provider] of Object.entries(this.providers)) {
      const configValidation = await provider.validateConfig().catch(err => ({
        isValid: false,
        missing: [err.message],
        details: {}
      }));

      result.push({
        id: provider.id,
        name: provider.name,
        isActive: id === activeId,
        isConfigured: configValidation.isValid,
        missingFields: configValidation.missing || [],
        details: configValidation.details || {},
        capabilities: {
          supportsRecordings: true,
          supportsTranscripts: true,
          supportsEndingCall: true,
          supportsDynamicPrompts: true,
          supportsWebhooks: true
        }
      });
    }

    return result;
  }

  /**
   * Test connection to a specific provider.
   * @param {string} providerId
   */
  async testProvider(providerId) {
    const provider = await this.getProvider(providerId);
    return await provider.testConnection();
  }

  /**
   * List assistants / agents for a specific provider.
   * @param {string} providerId
   */
  async listAssistants(providerId) {
    const provider = await this.getProvider(providerId);
    return await provider.listAssistants();
  }

  /**
   * List phone numbers for a specific provider.
   * @param {string} providerId
   */
  async listPhoneNumbers(providerId) {
    const provider = await this.getProvider(providerId);
    return await provider.listPhoneNumbers();
  }

  /**
   * Save credentials and configuration for a specific provider.
   */
  async saveProviderConfig(providerId, config = {}, workspaceId = null) {
    const wsId = getCurrentWorkspaceId(workspaceId);
    const id = String(providerId || '').toLowerCase();
    if (!this.providers[id]) {
      throw new Error(`Unknown provider: ${providerId}`);
    }

    if (id === 'vapi') {
      if (config.apiKey !== undefined && !isMaskedPlaceholder(config.apiKey)) await setSetting('VAPI_API_KEY', config.apiKey, wsId);
      if (config.assistantId !== undefined) await setSetting('VAPI_ASSISTANT_ID', config.assistantId, wsId);
      if (config.phoneNumberId !== undefined) await setSetting('VAPI_PHONE_NUMBER_ID', config.phoneNumberId, wsId);
    } else if (id === 'retell') {
      if (config.apiKey !== undefined && !isMaskedPlaceholder(config.apiKey)) await setSetting('RETELL_API_KEY', config.apiKey, wsId);
      if (config.agentId !== undefined) await setSetting('RETELL_AGENT_ID', config.agentId, wsId);
      if (config.phoneNumber !== undefined) await setSetting('RETELL_PHONE_NUMBER', config.phoneNumber, wsId);
    } else if (id === 'omnidimension') {
      if (config.apiKey !== undefined && !isMaskedPlaceholder(config.apiKey)) await setSetting('OMNIDIMENSION_API_KEY', config.apiKey, wsId);
      if (config.agentId !== undefined) await setSetting('OMNIDIMENSION_AGENT_ID', config.agentId, wsId);
      if (config.phoneNumber !== undefined) await setSetting('OMNIDIMENSION_PHONE_NUMBER', config.phoneNumber, wsId);
      if (config.baseUrl !== undefined) {
        const cleanUrl = String(config.baseUrl || '').trim();
        if (cleanUrl) await assertSafeTargetUrl(cleanUrl, { workspaceId: wsId });
        await setSetting('OMNIDIMENSION_BASE_URL', cleanUrl, wsId);
      }
    }

    await logActivity('calling', 'provider_config_saved', 'success', `Updated settings for ${this.providers[id].name}`, wsId);
    return { success: true, message: `Configuration saved for ${this.providers[id].name}` };
  }

  /**
   * Initiate an outbound call to an individual lead via the chosen provider.
   */
  async dispatchCall({ leadId, providerId, customOpeningMessage, assistantId, fromNumber, campaignId, workspaceId = null }) {
    const wsId = getCurrentWorkspaceId(workspaceId);
    const lead = await queryOne('SELECT * FROM calling_leads WHERE id = $1 AND workspace_id = $2', [leadId, wsId]);
    if (!lead) {
      throw new Error(`Lead #${leadId} not found`);
    }

    // Check DNC suppression
    const formattedPhone = formatPhoneNumber(lead.phone_number || lead.phone);
    if ((await isNumberSuppressed(formattedPhone, wsId)) || lead.call_status === 'dnc' || lead.do_not_contact === 1) {
      throw new Error(`Phone number ${formattedPhone} is on the Do Not Call (DNC) list.`);
    }

    // Resolve target provider: parameter > campaign setting > default active provider
    let resolvedProviderId = providerId;
    let campaign = null;
    if (campaignId || lead.campaign_id) {
      campaign = await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [campaignId || lead.campaign_id, wsId]);
      if (!resolvedProviderId && campaign && campaign.provider) {
        resolvedProviderId = campaign.provider;
      }
    }
    const provider = await this.getProvider(resolvedProviderId, wsId);

    // Call validation on the provider
    const validation = await provider.validateConfig();
    if (!validation.isValid) {
      throw new Error(`${provider.name} is missing configuration: ${validation.missing.join(', ')}`);
    }

    // Dispatch via provider
    const dispatchResult = await provider.dispatchCall({
      lead,
      campaign,
      customOpeningMessage,
      assistantId,
      fromNumber
    });

    return dispatchResult;
  }

  /**
   * Sync call outcome, transcript, recording, and duration from provider API.
   */
  async syncCall(callId, providerId, workspaceId = null) {
    // If providerId not given, lookup call in call_logs to detect provider
    let targetProviderId = providerId;
    if (!targetProviderId) {
      const callLog = await queryOne('SELECT provider, workspace_id FROM call_logs WHERE external_call_id = $1', [callId]);
      if (callLog && callLog.provider) {
        targetProviderId = callLog.provider;
      }
      if (!workspaceId && callLog?.workspace_id) {
        workspaceId = callLog.workspace_id;
      }
    }

    const provider = await this.getProvider(targetProviderId, workspaceId);
    return await provider.syncCallDetails(callId);
  }

  /**
   * End an active call.
   */
  async endCall(callId, providerId, workspaceId = null) {
    let targetProviderId = providerId;
    if (!targetProviderId) {
      const callLog = await queryOne('SELECT provider, workspace_id FROM call_logs WHERE external_call_id = $1', [callId]);
      if (callLog && callLog.provider) {
        targetProviderId = callLog.provider;
      }
      if (!workspaceId && callLog?.workspace_id) {
        workspaceId = callLog.workspace_id;
      }
    }

    const provider = await this.getProvider(targetProviderId, workspaceId);
    return await provider.endCall(callId);
  }

  /**
   * Route incoming provider webhook to the appropriate provider adapter.
   */
  async processWebhook(providerId, payload, headers, workspaceId = null) {
    const provider = await this.getProvider(providerId, workspaceId);
    return await provider.processWebhook(payload, headers);
  }
}

// Export singleton instance
const providerManager = new ProviderManager();
module.exports = providerManager;
