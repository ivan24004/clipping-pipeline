import fs from 'node:fs';
import { google } from 'googleapis';

export async function uploadToYouTube({
  videoPath,
  title,
  description = '',
  privacyStatus,
  credentials,
  config,
  googleLib = google,
}) {
  const clientId = credentials?.clientId || config.youtube.clientId;
  const clientSecret = credentials?.clientSecret || config.youtube.clientSecret;
  const redirectUri = credentials?.redirectUri || config.youtube.redirectUri;
  const refreshToken = credentials?.refreshToken || config.youtube.refreshToken;
  const accessToken = credentials?.accessToken || undefined;

  if (!clientId || !clientSecret) {
    throw new Error('YouTube OAuth2 client credentials (YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET) are not configured');
  }
  if (!refreshToken && !accessToken) {
    throw new Error('YouTube OAuth2 refresh token is not configured');
  }

  const oauth2Client = new googleLib.auth.OAuth2(clientId, clientSecret, redirectUri);
  oauth2Client.setCredentials({
    refresh_token: refreshToken,
    access_token: accessToken,
  });

  const youtube = googleLib.youtube({ version: 'v3', auth: oauth2Client });
  const finalDescription = description.includes('#Shorts')
    ? description
    : [description, '#Shorts'].filter(Boolean).join('\n\n');

  const response = await youtube.videos.insert(
    {
      part: ['snippet', 'status'],
      notifySubscribers: false,
      requestBody: {
        snippet: {
          title,
          description: finalDescription,
          categoryId: '22',
        },
        status: {
          privacyStatus: privacyStatus || config.youtube.defaultPrivacy || 'public',
          selfDeclaredMadeForKids: false,
        },
      },
      media: {
        mimeType: 'video/mp4',
        body: fs.createReadStream(videoPath),
      },
    },
    {
      // Forces resumable upload protocol in googleapis / gaxios
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    }
  );

  const remoteId = response?.data?.id;
  if (!remoteId) {
    throw new Error('YouTube API did not return a video ID');
  }

  return {
    remoteId,
    remoteUrl: `https://youtube.com/shorts/${remoteId}`,
  };
}
