const path = require('node:path');

function inferMediaKindFromUrl(url, explicitType = '') {
  const cleanType = String(explicitType || '').toLowerCase();
  if (cleanType === 'video') return 'video';
  if (cleanType === 'image' || cleanType === 'photo') return 'image';
  if (cleanType === 'document') return 'document';
  const cleanUrl = String(url || '').toLowerCase();
  if (/\.(mp4|mov|avi|mkv|webm|m4v)(\?|#|$)/i.test(cleanUrl)) return 'video';
  if (/\.(pdf|csv|xlsx|xls|doc|docx|ppt|pptx|txt|md|json|zip)(\?|#|$)/i.test(cleanUrl)) return 'document';
  return 'image';
}

function normalizePostMediaItems(rawItems, fallbackUrl = null, fallbackType = null) {
  const list = [];
  if (Array.isArray(rawItems)) {
    for (const raw of rawItems) {
      if (!raw) continue;
      const item = typeof raw === 'string' ? { url: raw } : raw;
      const url = String(item.url || item.media_url || '').trim();
      if (!url || url === 'null' || url === 'undefined') continue;
      list.push({
        url,
        media_type: inferMediaKindFromUrl(url, item.media_type || item.type || fallbackType),
        name: item.name || item.originalName || path.basename(url.split('?')[0]) || 'media',
        mime_type: item.mime_type || item.mimeType || undefined,
        size: Number.isFinite(Number(item.size)) ? Number(item.size) : undefined
      });
    }
  }
  const cleanFallback = fallbackUrl ? String(fallbackUrl).trim() : '';
  if (list.length === 0 && cleanFallback && cleanFallback !== 'null' && cleanFallback !== 'undefined') {
    list.push({
      url: cleanFallback,
      media_type: inferMediaKindFromUrl(cleanFallback, fallbackType),
      name: path.basename(cleanFallback.split('?')[0]) || 'media'
    });
  }
  return list;
}

module.exports = { inferMediaKindFromUrl, normalizePostMediaItems };
