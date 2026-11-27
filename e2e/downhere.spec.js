import { test, expect } from '@playwright/test';

const BASE_URL = process.env.BASE_URL || 'https://downhere.vercel.app';

test.describe('Downhere E2E User Flows', () => {
  test.setTimeout(120000);

  test('YouTube extraction, subtitles, and download confirmations (audio, thumbnail, subtitles, video)', async ({ page }) => {
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });

    const input = page.locator('#url-input');
    const extractBtn = page.locator('#extract-btn');
    await expect(input).toBeVisible();
    await expect(page.locator('#recent-history-section')).toBeVisible();
    await expect(page.locator('#recent-history-pills')).toContainText('No recent links yet');

    // Extract YouTube video with subtitles
    await input.fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await extractBtn.click();

    await expect(page.locator('#media-preview-card')).toBeVisible({ timeout: 25000 });
    await expect(page.locator('#preview-platform-badge')).toContainText(/youtube/i);

    // 1. Audio download confirmation (preserving SVG icon)
    await page.locator('.format-tab[data-type="audio"]').click();
    await expect(page.locator('#audio-quality-section')).toBeVisible();
    await expect(page.locator('#audio-quality-pills')).toContainText('MP3 320 kbps');
    await page.locator('#audio-quality-pills .quality-pill', { hasText: '(Direct)' }).first().click();
    await page.locator('#download-primary-btn').click();
    await expect(page.locator('#spotlight-status')).toContainText('Audio download started!', { timeout: 25000 });
    await expect(page.locator('#download-primary-btn')).toContainText('Download Started');
    expect(await page.locator('#download-primary-btn svg').count()).toBe(1);

    // 2. Thumbnail download confirmation
    await page.locator('.format-tab[data-type="photo"]').click();
    await page.locator('#download-primary-btn').click();
    await expect(page.locator('#spotlight-status')).toContainText('Thumbnail download started!');

    // 3. Subtitles options & download confirmation
    const subTab = page.locator('.format-tab[data-type="subtitles"]');
    await expect(subTab).toBeVisible();
    await subTab.click();
    await expect(page.locator('#subtitles-section')).toBeVisible();
    const subOptionsCount = await page.locator('#subtitles-select option').count();
    expect(subOptionsCount).toBeGreaterThan(1);
    await page.locator('#download-primary-btn').click();
    await expect(page.locator('#spotlight-status')).toContainText('Subtitles download started!');

    // 4. Muxed video download confirmation (360p MP4 + Audio)
    await page.locator('.format-tab[data-type="video"]').click();
    await page.locator('#video-quality-pills .quality-pill', { hasText: '360p' }).click();
    await page.locator('#download-primary-btn').click();
    await expect(page.locator('#spotlight-status')).toContainText('Video download started!');
  });

  test('Recent history persist, reopen, and clear to empty state', async ({ page }) => {
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });

    await page.locator('#url-input').fill('https://www.instagram.com/reel/CDUMkliABpa/');
    await page.locator('#extract-btn').click();
    await expect(page.locator('#media-preview-card')).toBeVisible({ timeout: 25000 });
    await expect(page.locator('#preview-platform-badge')).toContainText(/instagram/i);

    // Recent pill & clear button should be visible
    const recentPill = page.locator('#recent-history-pills .recent-pill').first();
    await expect(recentPill).toBeVisible();
    await expect(page.locator('#recent-clear-btn')).toBeVisible();

    // Clear input, then click recent pill to reopen
    await page.locator('#clear-btn').click();
    await expect(page.locator('#url-input')).toHaveValue('');
    await recentPill.click();
    await expect(page.locator('#url-input')).toHaveValue('https://www.instagram.com/reel/CDUMkliABpa/');
    await expect(page.locator('#media-preview-card')).toBeVisible({ timeout: 25000 });

    // Clear recent history -> empty state
    await page.locator('#recent-clear-btn').click();
    await expect(page.locator('#recent-history-pills')).toContainText('No recent links yet');
    await expect(page.locator('#recent-clear-btn')).toBeHidden();
  });

  test('Facebook video extraction succeeds', async ({ page }) => {
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });

    await page.locator('#url-input').fill('https://www.facebook.com/watch/?v=10153231379946729');
    await page.locator('#extract-btn').click();

    await expect(page.locator('#media-preview-card')).toBeVisible({ timeout: 25000 });
    await expect(page.locator('#preview-platform-badge')).toContainText(/facebook/i);
    const audioTab = page.locator('.format-tab[data-type="audio"]');
    await expect(audioTab).toBeVisible();
    await audioTab.click();
    await expect(page.locator('#audio-quality-section')).toBeVisible();
    await expect(page.locator('#audio-quality-pills')).toContainText('MP3 320 kbps');
  });

  test('Clipboard suggestion on focus return, replace with new link, and accept', async ({ context, page }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE_URL });
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });

    const firstUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const secondUrl = 'https://www.instagram.com/reel/CDUMkliABpa/';

    // Copy first link and trigger focus
    await page.evaluate(async (url) => {
      await navigator.clipboard.writeText(url);
      window.dispatchEvent(new Event('focus'));
    }, firstUrl);

    await expect(page.locator('#clipboard-banner')).toHaveClass(/active/, { timeout: 5000 });
    await expect(page.locator('#clipboard-url')).toHaveText(firstUrl);

    // Copy second link and trigger focus -> should replace suggestion
    await page.evaluate(async (url) => {
      await navigator.clipboard.writeText(url);
      window.dispatchEvent(new Event('focus'));
    }, secondUrl);

    await expect(page.locator('#clipboard-url')).toHaveText(secondUrl, { timeout: 5000 });

    // Accept clipboard suggestion -> populates input and extracts
    await page.locator('#clipboard-download-btn').click();
    await expect(page.locator('#url-input')).toHaveValue(secondUrl);
    await expect(page.locator('#media-preview-card')).toBeVisible({ timeout: 25000 });
  });

  test('YouTube Shorts portrait extraction and 206 stream download', async ({ page, request }) => {
    const ytStreamUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const dlCheck = await request.get(`${BASE_URL}/api/download?${new URLSearchParams({
      url: ytStreamUrl,
      mediaType: 'video',
      formatId: '18',
    }).toString()}`, { headers: { Range: 'bytes=0-1023' } });
    expect([200, 206]).toContain(dlCheck.status());

    const shortsUrl = 'https://www.youtube.com/shorts/iyq6uDzz1ik';
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });

    await page.locator('#url-input').fill(shortsUrl);
    await page.locator('#extract-btn').click();

    const previewCard = page.locator('#media-preview-card');
    const errorStatus = page.locator('#spotlight-status.error');
    await expect(page.locator('#media-preview-card:not(.hidden), #spotlight-status.error')).toBeVisible({ timeout: 25000 });

    if (await previewCard.isVisible()) {
      await expect(page.locator('#preview-platform-badge')).toContainText(/youtube/i);
      await expect(page.locator('#video-quality-pills .quality-pill', { hasText: '1080p' })).toBeVisible();
      const shortsDl = await request.get(`${BASE_URL}/api/download?${new URLSearchParams({
        url: shortsUrl,
        mediaType: 'video',
        formatId: '137',
      }).toString()}`, { headers: { Range: 'bytes=0-1023' } });
      expect([200, 206]).toContain(shortsDl.status());
    } else {
      await expect(errorStatus).toContainText('YouTube blocked cloud extraction');
    }
  });

  test('Instagram and Facebook profile picture extraction and download', async ({ page, request }) => {
    const profileUrls = [
      'https://www.instagram.com/cristiano/',
      'https://www.facebook.com/profile.php?id=4',
      'https://m.facebook.com/zuck',
      'https://www.facebook.com/Cristiano',
    ];
    for (const profileUrl of profileUrls) {
      const extRes = await request.post(`${BASE_URL}/api/extract`, {
        data: { url: profileUrl },
      });
      expect(extRes.status()).toBe(200);
      const data = await extRes.json();
      expect(data.status).toBe('success');
      expect(data.type).toBe('photo');
      expect(Array.isArray(data.photos)).toBe(true);
      expect(data.photos.length).toBeGreaterThan(0);
      expect(data.photos[0].url).toMatch(/^https?:\/\//);

      const dlRes = await request.get(`${BASE_URL}/api/download?${new URLSearchParams({
        url: profileUrl,
        mediaType: 'photo',
        photoIndex: '0',
      }).toString()}`);
      expect(dlRes.status()).toBe(200);
      expect(dlRes.headers()['content-type']).toMatch(/^image\//);
      const body = await dlRes.body();
      expect(body.length).toBeGreaterThan(500);
    }

    // Verify UI preview image loads without CORP block
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
    await page.locator('#url-input').fill('https://www.facebook.com/Cristiano');
    await page.locator('#extract-btn').click();
    await expect(page.locator('#media-preview-card')).toBeVisible({ timeout: 25000 });
    const photoImg = page.locator('#preview-photo-img');
    await expect(photoImg).toBeVisible();
    await expect(async () => {
      const natW = await photoImg.evaluate((el) => (el.complete ? el.naturalWidth : 0));
      expect(natW).toBeGreaterThan(0);
    }).toPass({ timeout: 15000 });
  });

  test('Universal video-to-MP3 browser conversion (libmp3lame)', async ({ page }) => {
    test.setTimeout(180000);
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });

    await page.locator('#url-input').fill('https://www.instagram.com/reel/CDUMkliABpa/');
    await page.locator('#extract-btn').click();
    await expect(page.locator('#media-preview-card')).toBeVisible({ timeout: 25000 });
    await expect(page.locator('#preview-platform-badge')).toContainText(/instagram/i);

    await page.locator('.format-tab[data-type="audio"]').click();
    await expect(page.locator('#audio-quality-section')).toBeVisible();
    await expect(page.locator('#audio-quality-pills .quality-pill.active')).toContainText('MP3 320 kbps');

    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 140000 }),
      page.locator('#download-primary-btn').click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/\.mp3$/i);
    await expect(page.locator('#spotlight-status')).toContainText('MP3 Audio download started!', { timeout: 15000 });
  });
});
