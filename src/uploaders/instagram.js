function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function graphRequest(url, options, fetchImpl) {
  const res = await fetchImpl(url, options);
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok || data.error) {
    const msg = data?.error?.message || `HTTP ${res.status}: ${text.slice(0, 300)}`;
    throw new Error(`Instagram Graph API error: ${msg}`);
  }
  return data;
}

export async function uploadToInstagram({
  videoUrl,
  caption = '',
  credentials,
  config,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
}) {
  const version = config.instagram.graphApiVersion || 'v21.0';
  const accessToken = credentials?.accessToken || config.instagram.accessToken;
  const igUserId = credentials?.igUserId || config.instagram.userId;

  if (!accessToken || !igUserId) {
    throw new Error('Instagram Graph API credentials (IG_ACCESS_TOKEN / IG_USER_ID) are not configured');
  }
  if (!videoUrl) {
    throw new Error('PUBLIC_BASE_URL must be configured so Instagram can fetch the normalized video from /processed/');
  }

  const base = `https://graph.facebook.com/${version}`;

  // Step 1: Create REELS media container
  const createParams = new URLSearchParams({
    media_type: 'REELS',
    video_url: videoUrl,
    caption,
    access_token: accessToken,
  });
  const container = await graphRequest(
    `${base}/${encodeURIComponent(igUserId)}/media`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: createParams.toString(),
    },
    fetchImpl
  );

  const creationId = container.id;
  if (!creationId) {
    throw new Error('Instagram Graph API did not return a media container ID');
  }

  // Step 2: Poll container status until FINISHED
  const pollIntervalMs = config.instagram.pollIntervalMs ?? 5000;
  const pollTimeoutMs = config.instagram.pollTimeoutMs ?? 180000;
  const deadline = Date.now() + pollTimeoutMs;

  while (true) {
    const statusParams = new URLSearchParams({
      fields: 'status_code,status',
      access_token: accessToken,
    });
    const statusRes = await graphRequest(
      `${base}/${encodeURIComponent(creationId)}?${statusParams.toString()}`,
      { method: 'GET' },
      fetchImpl
    );

    const statusCode = statusRes.status_code;
    if (statusCode === 'FINISHED' || statusCode === 'PUBLISHED') {
      break;
    }
    if (statusCode === 'ERROR' || statusCode === 'EXPIRED') {
      throw new Error(`Instagram container ${creationId} failed with status ${statusCode}: ${statusRes.status || ''}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for Instagram container ${creationId} (last status: ${statusCode || 'unknown'})`);
    }
    await sleepImpl(pollIntervalMs);
  }

  // Step 3: Publish the container
  const publishParams = new URLSearchParams({
    creation_id: creationId,
    access_token: accessToken,
  });
  const published = await graphRequest(
    `${base}/${encodeURIComponent(igUserId)}/media_publish`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: publishParams.toString(),
    },
    fetchImpl
  );

  const remoteId = published.id;
  if (!remoteId) {
    throw new Error('Instagram Graph API did not return a published media ID');
  }

  return {
    remoteId,
    remoteUrl: `https://www.instagram.com/reel/${remoteId}/`,
  };
}
