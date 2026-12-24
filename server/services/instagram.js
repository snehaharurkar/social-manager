const { getSetting } = require('../db');

/**
 * Instagram API Service
 * Handles OAuth, fetching IG business accounts, fetching media, comments, replying and publishing
 */

// Generate OAuth URL for Instagram / Facebook Login
async function getInstagramAuthUrl(redirectUri, state, workspaceId = null) {
  const appId = await getSetting('META_APP_ID', workspaceId);
  if (!appId) {
    throw new Error('META_APP_ID is not configured in Settings');
  }

  const scopes = [
    'instagram_basic',
    'instagram_manage_comments',
    'instagram_content_publish',
    'pages_show_list',
    'pages_read_engagement'
  ];

  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(','),
    state: state || 'instagram_oauth'
  });

  return `https://www.facebook.com/v21.0/dialog/oauth?${params.toString()}`;
}

// Exchange authorization code for token
async function exchangeInstagramCode(code, redirectUri, workspaceId = null) {
  const appId = await getSetting('META_APP_ID', workspaceId);
  const appSecret = await getSetting('META_APP_SECRET', workspaceId);

  if (!appId || !appSecret) {
    throw new Error('META_APP_ID and META_APP_SECRET must be configured in Settings');
  }

  // 1. Exchange short-lived token
  const tokenRes = await fetch(
    `https://graph.facebook.com/v21.0/oauth/access_token?` + new URLSearchParams({
      client_id: appId,
      client_secret: appSecret,
      redirect_uri: redirectUri,
      code
    })
  );
  const tokenData = await tokenRes.json();
  if (tokenData.error) {
    throw new Error(tokenData.error.message);
  }

  // 2. Exchange for long-lived user token (60 days)
  const longTokenRes = await fetch(
    `https://graph.facebook.com/v21.0/oauth/access_token?` + new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: tokenData.access_token
    })
  );
  const longData = await longTokenRes.json();
  const userAccessToken = longData.access_token || tokenData.access_token;
  const expiresIn = longData.expires_in || 5184000; // ~60 days

  // 3. Find connected Instagram Business / Creator accounts via Pages
  const pagesRes = await fetch(
    `https://graph.facebook.com/v21.0/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name,profile_picture_url}&access_token=${userAccessToken}`
  );
  const pagesData = await pagesRes.json();

  const accounts = [];
  if (pagesData.data) {
    for (const page of pagesData.data) {
      if (page.instagram_business_account) {
        accounts.push({
          igUserId: page.instagram_business_account.id,
          username: page.instagram_business_account.username,
          name: page.instagram_business_account.name || page.instagram_business_account.username,
          avatarUrl: page.instagram_business_account.profile_picture_url,
          pageId: page.id,
          pageName: page.name,
          pageAccessToken: page.access_token
        });
      }
    }
  }

  return {
    accessToken: userAccessToken,
    expiresAt: Date.now() + (expiresIn * 1000),
    accounts
  };
}

// Fetch recent posts/media of the Instagram account
async function getInstagramMedia(accessToken, igUserId) {
  const res = await fetch(
    `https://graph.facebook.com/v21.0/${igUserId}/media?fields=id,caption,media_type,media_url,permalink,timestamp,thumbnail_url,like_count,comments_count&limit=20&access_token=${accessToken}`
  );
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  return data.data || [];
}

// Fetch comments on an Instagram post
async function getInstagramComments(accessToken, mediaId) {
  const res = await fetch(
    `https://graph.facebook.com/v21.0/${mediaId}/comments?fields=id,text,timestamp,username,from{id,username},like_count,replies{id,text,timestamp,username}&limit=50&access_token=${accessToken}`
  );
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  return (data.data || []).map(c => ({
    commentId: c.id,
    mediaId,
    authorName: c.username || c.from?.username || 'User',
    authorId: c.from?.id,
    text: c.text,
    publishedAt: c.timestamp,
    hasReplies: (c.replies?.data || []).length > 0
  }));
}

// Reply to an Instagram comment
async function replyToInstagramComment(accessToken, commentId, replyMessage) {
  const res = await fetch(
    `https://graph.facebook.com/v21.0/${commentId}/replies?access_token=${accessToken}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: replyMessage })
    }
  );
  const data = await res.json();
  if (data.error) {
    const err = new Error(data.error.message);
    err.statusCode = res.status || 400;
    err.providerErrorCode = data.error.code || null;
    // Meta OAuthException code 190 = access token expired / invalidated
    if (Number(data.error.code) === 190) err.code = 'META_TOKEN_EXPIRED';
    else if ([4, 17, 32, 613].includes(Number(data.error.code))) err.statusCode = 429;
    throw err;
  }
  return data; // { id: "reply_id" }
}

// Publish an Instagram Photo post
async function publishInstagramPost(accessToken, igUserId, imageUrl, caption) {
  // Step 1: Create container
  const containerRes = await fetch(
    `https://graph.facebook.com/v21.0/${igUserId}/media?access_token=${accessToken}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image_url: imageUrl,
        caption: caption
      })
    }
  );
  const containerData = await containerRes.json();
  if (containerData.error) throw new Error(containerData.error.message);

  const creationId = containerData.id;

  // Step 2: Publish container
  const publishRes = await fetch(
    `https://graph.facebook.com/v21.0/${igUserId}/media_publish?access_token=${accessToken}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ creation_id: creationId })
    }
  );
  const publishData = await publishRes.json();
  if (publishData.error) throw new Error(publishData.error.message);

  return publishData; // { id: "media_id" }
}

/**
 * Publishes a video as a Reel by uploading the file itself (Meta's resumable upload), so no public
 * web address is needed. Meta offers this for videos only; images still need a public URL.
 */
async function publishInstagramReelFromFile(accessToken, igUserId, filePath, caption, { pollMs = 5000, maxPolls = 60 } = {}) {
  const auth = { Authorization: `OAuth ${accessToken}` };
  const call = async (url, options, step) => {
    const res = await fetch(url, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(`Instagram ${step} failed: ${data.error?.message || data.debug_info?.message || `HTTP ${res.status}`}`);
    return data;
  };
  const container = await call(`https://graph.facebook.com/v21.0/${igUserId}/media`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ media_type: 'REELS', upload_type: 'resumable', caption })
  }, 'Reel setup');

  const bytes = await require('node:fs/promises').readFile(filePath);
  await call(`https://rupload.facebook.com/ig-api-upload/v21.0/${container.id}`, {
    method: 'POST',
    headers: { ...auth, offset: '0', file_size: String(bytes.length) },
    body: bytes
  }, 'video upload');

  for (let i = 0; ; i++) {
    const state = await call(`https://graph.facebook.com/v21.0/${container.id}?fields=status_code,status`, { headers: auth }, 'video check');
    if (state.status_code === 'FINISHED') break;
    if (['ERROR', 'EXPIRED'].includes(state.status_code)) throw new Error(`Instagram could not process the video: ${state.status || state.status_code}`);
    if (i >= maxPolls) throw new Error('Instagram did not finish processing the video in time.');
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return await call(`https://graph.facebook.com/v21.0/${igUserId}/media_publish`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ creation_id: container.id })
  }, 'publish');
}

async function waitForInstagramContainerReady(accessToken, containerId, maxAttempts = 6) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const statusRes = await fetch(
      `https://graph.facebook.com/v21.0/${containerId}?fields=status_code&access_token=${accessToken}`
    );
    const statusData = await statusRes.json().catch(() => ({}));
    if (statusData?.status_code === 'FINISHED' || !statusData?.status_code) return;
    if (statusData?.status_code === 'ERROR') {
      throw new Error(`Instagram media container ${containerId} processing failed.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

// Publish an Instagram Carousel post (2 to 10 images/videos)
async function publishInstagramCarouselPost(accessToken, igUserId, mediaItems, caption) {
  if (!Array.isArray(mediaItems) || mediaItems.length < 2 || mediaItems.length > 10) {
    throw new Error('Instagram carousel posts require between 2 and 10 image or video items.');
  }

  const childIds = [];
  for (const item of mediaItems) {
    const url = typeof item === 'string' ? item : item?.url;
    if (!url) throw new Error('Carousel item is missing a valid media URL.');
    const isVideo = (typeof item === 'object' && item?.media_type === 'video')
      || /\.(mp4|mov|avi|mkv|webm|m4v)(\?|#|$)/i.test(String(url));

    const itemPayload = isVideo
      ? { is_carousel_item: true, video_url: url, media_type: 'VIDEO' }
      : { is_carousel_item: true, image_url: url };

    const itemRes = await fetch(
      `https://graph.facebook.com/v21.0/${igUserId}/media?access_token=${accessToken}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(itemPayload)
      }
    );
    const itemData = await itemRes.json();
    if (itemData.error) throw new Error(itemData.error.message);
    if (!itemData.id) throw new Error('Failed to create Instagram carousel item container.');
    if (isVideo) {
      await waitForInstagramContainerReady(accessToken, itemData.id);
    }
    childIds.push(itemData.id);
  }

  const carouselRes = await fetch(
    `https://graph.facebook.com/v21.0/${igUserId}/media?access_token=${accessToken}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        media_type: 'CAROUSEL',
        children: childIds,
        caption
      })
    }
  );
  const carouselData = await carouselRes.json();
  if (carouselData.error) throw new Error(carouselData.error.message);

  const publishRes = await fetch(
    `https://graph.facebook.com/v21.0/${igUserId}/media_publish?access_token=${accessToken}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ creation_id: carouselData.id })
    }
  );
  const publishData = await publishRes.json();
  if (publishData.error) throw new Error(publishData.error.message);

  return {
    ...publishData,
    carouselCount: childIds.length
  };
}

module.exports = {
  getInstagramAuthUrl,
  exchangeInstagramCode,
  getInstagramMedia,
  getInstagramComments,
  replyToInstagramComment,
  publishInstagramPost,
  publishInstagramReelFromFile,
  publishInstagramCarouselPost
};
