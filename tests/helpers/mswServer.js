const { setupServer } = require('msw/node');
const { http, HttpResponse, passthrough } = require('msw');

// External HTTP mocks so tests never hit live Meta/Telegram/Google/Vapi/OpenAI/SMTP APIs
const defaultHandlers = [
  http.all(/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//, () => passthrough()),
  http.post('https://graph.facebook.com/*', () => {
    return HttpResponse.json({
      messaging_product: 'whatsapp',
      contacts: [{ wa_id: '919876543210' }],
      messages: [{ id: `wamid.mock_${Date.now()}` }]
    });
  }),
  http.get('https://graph.facebook.com/*', () => {
    return HttpResponse.json({
      id: 'mock_wa_phone_id',
      display_phone_number: '+1 555-010-2000',
      verified_name: 'Mock Business',
      quality_rating: 'GREEN'
    });
  }),
  http.post('https://api.telegram.org/*', () => {
    return HttpResponse.json({
      ok: true,
      result: { message_id: Math.floor(Math.random() * 100000), chat: { id: 12345 } }
    });
  }),
  http.get('https://api.telegram.org/*', () => {
    return HttpResponse.json({
      ok: true,
      result: { id: 999888, is_bot: true, username: 'mock_socialmanager_bot', first_name: 'Mock Bot' }
    });
  }),
  http.post('https://api.vapi.ai/call*', () => {
    return HttpResponse.json({
      id: `vapi_call_mock_${Date.now()}`,
      status: 'queued'
    });
  }),
  http.get('https://api.vapi.ai/call/*', () => {
    return HttpResponse.json({
      id: 'vapi_call_mock',
      status: 'ended',
      endedReason: 'customer-ended-call',
      duration: 42,
      transcript: 'Hello! Yes I am interested in learning more.',
      analysis: { summary: 'Customer expressed interest in the program.' },
      cost: 0.05
    });
  }),
  http.get('https://api.vapi.ai/assistant', () => {
    return HttpResponse.json([{ id: 'ast_mock_1', name: 'Mock Aria Assistant', model: { model: 'gpt-4o-mini' } }]);
  }),
  http.get('https://api.vapi.ai/phone-number', () => {
    return HttpResponse.json([{ id: 'pn_mock_1', number: '+15550001111', provider: 'twilio', status: 'active' }]);
  }),
  http.post('https://api.openai.com/v1/chat/completions', () => {
    return HttpResponse.json({
      choices: [{ message: { content: '{"summary":"Mock AI summary","intent":"interested","reply":"Happy to help!"}' } }]
    });
  })
];

const mswServer = setupServer(...defaultHandlers);

module.exports = {
  mswServer,
  http,
  HttpResponse
};
