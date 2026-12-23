const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');
const { deflateRawSync, inflateRawSync } = require('node:zlib');
const { expect, test } = require('@playwright/test');

function shareId(key) {
  return createHash('sha256').update(key).digest('base64url');
}

function shareToken(issuedAt, key) {
  const token = Buffer.alloc(20);
  token.writeUInt32BE(issuedAt);
  key.copy(token, 4);
  return token.toString('base64url');
}

test('copies a short encrypted link that independently restores the exact long text', async ({ browser, page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Native clipboard permissions are granted in Chromium.');

  const literal = '<em>文字のまま</em>\t🍵 e\u0301';
  const paragraphs = Array.from({ length: 180 }, (_, index) => {
    const mixedText = createHash('sha256').update(String(index)).digest('hex');
    return `  確認用の文章 ${index + 1}。\n\n${literal} ${mixedText}\n`;
  });
  const source = `${paragraphs.join('\n')} 末尾の空白  \n`;
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  const cleanURL = page.url();
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  const share = page.getByRole('button', { name: 'リンクをコピー' });
  await expect(share).toBeHidden();
  await input.fill(source);
  await page.evaluate(() => navigator.clipboard.writeText(''));
  const uploadRequest = page.waitForRequest(request => request.method() === 'POST' && request.url().includes('/api/share/'));
  await share.click();
  await expect(page.getByRole('status')).toHaveText('リンクをコピーしました（7日間有効）');

  const link = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(link.hash).toMatch(/^#s1=[A-Za-z0-9_-]{27}$/);
  const token = Buffer.from(link.hash.slice('#s1='.length), 'base64url');
  expect(token).toHaveLength(20);
  const issuedAt = token.readUInt32BE();
  const key = token.subarray(4);
  const sharedURL = link.href;
  if (link.origin === 'https://viewer.2-38.com') expect(sharedURL).toHaveLength(55);
  link.hash = '';
  expect(link.href).toBe(cleanURL);

  const upload = await uploadRequest;
  const id = shareId(key);
  const uploadURL = new URL(`/api/share/${id}`, cleanURL).href;
  const downloadURL = new URL(`/api/share/${issuedAt}/${id}`, cleanURL).href;
  expect(upload.url()).toBe(uploadURL);
  const uploadResponse = await upload.response();
  expect(uploadResponse.status()).toBe(201);
  expect(await uploadResponse.text()).toBe(String(issuedAt));
  const wire = upload.postDataBuffer();
  expect(wire.includes(key)).toBe(false);
  expect(wire.includes(Buffer.from(literal, 'utf8'))).toBe(false);
  const decipher = createDecipheriv('aes-128-gcm', key, wire.subarray(0, 12));
  decipher.setAuthTag(wire.subarray(-16));
  const compressed = Buffer.concat([decipher.update(wire.subarray(12, -16)), decipher.final()]);
  expect(inflateRawSync(compressed).toString('utf8')).toBe(source);

  for (let recipient = 0; recipient < 2; recipient++) {
    const reader = await browser.newPage();
    try {
      const download = reader.waitForResponse(response => response.url() === downloadURL && response.request().method() === 'GET');
      await reader.goto(sharedURL);
      const readerInput = reader.getByRole('textbox', { name: '文章', exact: true });
      await expect(readerInput).toHaveValue(source);
      expect((await download).status()).toBe(200);
      await expect(reader).toHaveURL(cleanURL);
      await reader.reload();
      await expect(readerInput).toHaveValue('');
    } finally {
      await reader.close();
    }
  }

  const expiredAt = issuedAt - 7 * 24 * 60 * 60 - 60;
  expect((await context.request.get(`/api/share/${expiredAt}/${id}`)).status()).toBe(404);
});

test('leaves a missing short link blank and reports its expiry or absence', async ({ page }) => {
  const key = randomBytes(16);
  const issuedAt = Math.floor(Date.now() / 1000);
  const path = `/api/share/${issuedAt}/${shareId(key)}`;
  const missing = page.waitForResponse(response => new URL(response.url()).pathname === path);
  await page.goto(`/#s1=${shareToken(issuedAt, key)}`);
  expect((await missing).status()).toBe(404);
  await expect(page.getByRole('textbox', { name: '文章', exact: true })).toHaveValue('');
  await expect(page.getByRole('status')).toHaveText('共有リンクの有効期限が切れたか、見つかりません');
  await expect(page).toHaveURL(url => !url.hash);
});

test('opens external raw-deflate links and leaves malformed links blank', async ({ page }) => {
  const source = '  改行や空白を含む文章\n\n🌱\t続き  \n';
  const payload = deflateRawSync(Buffer.from(source, 'utf8')).toString('base64url');
  await page.goto(`/#v1=${payload}`);
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  await expect(input).toHaveValue(source);
  await expect(page).toHaveURL(url => !url.hash);

  // _w decodes to a reserved DEFLATE block type.
  await page.goto('/?invalid#v1=_w');
  await expect(input).toHaveValue('');
  await expect(page.getByRole('status')).toBeVisible();
  await expect(page.getByRole('status')).not.toBeEmpty();
});

test('clears a consumed short share when Back stays in the same document', async ({ page, request }) => {
  const source = '同じタブで開いた文章';
  const key = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-128-gcm', key, iv);
  const encrypted = cipher.update(deflateRawSync(Buffer.from(source, 'utf8')));
  const wire = Buffer.concat([iv, encrypted, cipher.final(), cipher.getAuthTag()]);
  await page.goto('/');
  const cleanURL = page.url();
  const upload = await request.post(`/api/share/${shareId(key)}`, {
    headers: { Origin: new URL(cleanURL).origin, 'Content-Type': 'application/octet-stream' },
    data: wire,
  });
  expect(upload.status()).toBe(201);
  const issuedAt = Number(await upload.text());
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  await input.click();
  await page.evaluate(hash => { location.hash = hash; }, `s1=${shareToken(issuedAt, key)}`);
  await expect(input).toHaveValue(source);
  await expect(page).toHaveURL(cleanURL);
  await page.evaluate(() => history.back());
  await expect(input).toHaveValue('');
  await expect(page.getByRole('button', { name: 'リンクをコピー' })).toBeHidden();
});

test('does not upload or copy a stale draft while the share module is pending', async ({ page }) => {
  const uploads = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/share/')) uploads.push(request.url());
  });
  let releaseCodec;
  const codecPaused = new Promise(resolve => { releaseCodec = resolve; });
  await page.route('**/share-codec.js', async route => {
    await codecPaused;
    await route.continue();
  });
  await page.addInitScript(() => {
    window.clipboardWrites = { started: 0, copied: [] };
    navigator.clipboard.write = async ([item]) => {
      window.clipboardWrites.started++;
      const blob = await item.getType('text/plain');
      window.clipboardWrites.copied.push(await blob.text());
    };
  });

  await page.goto('/');
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  const share = page.getByRole('button', { name: 'リンクをコピー' });
  try {
    await input.fill('最初の本文');
    await share.click();
    await expect(share).toBeDisabled();
    await share.evaluate(button => button.click());
    expect(await page.evaluate(() => window.clipboardWrites.started)).toBe(1);
    await input.fill('共有したい本文');
  } finally {
    releaseCodec();
  }

  await expect(share).toBeEnabled();
  expect(uploads).toEqual([]);
  expect(await page.evaluate(() => window.clipboardWrites.copied)).toEqual([]);
  await share.click();
  await expect(page.getByRole('status')).toHaveText('リンクをコピーしました（7日間有効）');
  const [link] = await page.evaluate(() => window.clipboardWrites.copied);
  await input.fill('別の本文');
  await page.goto(link);
  await expect(input).toHaveValue('共有したい本文');
});

test('editing a draft frees the copy button even when a previous clipboard write stalls', async ({ page }) => {
  await page.addInitScript(() => {
    window.pendingWrites = [];
    navigator.clipboard.write = async ([item]) => {
      await item.getType('text/plain');
      await new Promise(resolve => window.pendingWrites.push(resolve));
    };
  });
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  const share = page.getByRole('button', { name: 'リンクをコピー' });
  await input.fill('first draft');
  await share.click();
  await page.waitForFunction(() => window.pendingWrites.length === 1);
  await expect(share).toBeDisabled();

  await input.fill('revised draft');
  await expect(share).toBeEnabled();
  await share.click();
  await page.waitForFunction(() => window.pendingWrites.length === 2);
  await page.evaluate(() => window.pendingWrites[0]());
  await expect(share).toBeDisabled();
  await expect(page.getByRole('status')).toBeEmpty();

  await page.evaluate(() => window.pendingWrites[1]());
  await expect(share).toBeEnabled();
  await expect(page.getByRole('status')).toHaveText('リンクをコピーしました（7日間有効）');
});

test('clipboard denial selects a manual link and editing removes it', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.clipboard.write = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
  });
  await page.goto('/?source=fixture');
  const input = page.locator('#text');
  const link = page.locator('#share-link');
  await input.fill('draft for manual copy');
  await page.locator('#copy-link').click();
  await expect(link).toBeFocused();
  const address = new URL(await link.inputValue());
  expect(address.search).toBe('');
  expect(address.hash).toMatch(/^#s1=[A-Za-z0-9_-]{27}$/);
  expect(await link.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd))).toBe(address.href);
  await input.fill('new draft');
  await expect(link).toBeHidden();
  await expect(link).toHaveValue('');
  await expect(page.getByRole('status')).toBeEmpty();
});

test('a whitespace-only draft stays shareable until every character is removed', async ({ page }) => {
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  const share = page.getByRole('button', { name: 'リンクをコピー' });
  await input.fill('  \n\t');
  await expect(share).toBeVisible();
  await input.fill('');
  await expect(share).toBeHidden();
});

test('share API enforces origin, media type, body length, method, and timestamp guards', async ({ request, baseURL }) => {
  const origin = new URL(baseURL).origin;
  const id = shareId(randomBytes(16));
  const payload = randomBytes(48);

  const missingOrigin = await request.post(`/api/share/${id}`, {
    headers: { 'Content-Type': 'application/octet-stream' },
    data: payload,
  });
  expect(missingOrigin.status()).toBe(403);
  expect(missingOrigin.headers()['cache-control']).toBe('no-store');
  expect(missingOrigin.headers()['x-content-type-options']).toBe('nosniff');

  const wrongType = await request.post(`/api/share/${id}`, {
    headers: { Origin: origin, 'Content-Type': 'text/plain' },
    data: payload,
  });
  expect(wrongType.status()).toBe(415);

  const tooShort = await request.post(`/api/share/${id}`, {
    headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
    data: randomBytes(29),
  });
  expect(tooShort.status()).toBe(400);

  const wrongMethod = await request.put(`/api/share/${id}`, {
    headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
    data: payload,
  });
  expect(wrongMethod.status()).toBe(405);
  expect(wrongMethod.headers().allow).toBe('POST');

  const futureTs = Math.floor(Date.now() / 1000) + 3600;
  const futureGet = await request.get(`/api/share/${futureTs}/${id}`);
  expect(futureGet.status()).toBe(404);

  const wrongDownloadMethod = await request.post(`/api/share/${futureTs}/${id}`);
  expect(wrongDownloadMethod.status()).toBe(405);
  expect(wrongDownloadMethod.headers().allow).toBe('GET');

  const invalidPath = await request.get('/api/share/not-a-valid-id');
  expect(invalidPath.status()).toBe(404);
});

test('reports size-limit (413) and rate-limit (429) responses clearly when creating or opening shares', async ({ page }) => {
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  const share = page.getByRole('button', { name: 'リンクをコピー' });
  const status = page.getByRole('status');

  await page.route('**/api/share/*', async route => {
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 413 });
      return;
    }
    await route.continue();
  });
  await input.fill('サーバー上限超過の確認');
  await share.click();
  await expect(status).toHaveText('文章が長いため、共有リンクを作れませんでした');
  await page.unroute('**/api/share/*');

  await page.route('**/api/share/*', async route => {
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 429, headers: { 'Retry-After': '60' } });
      return;
    }
    await route.continue();
  });
  await share.click();
  await expect(status).toHaveText('アクセスが集中しています。少し待ってからもう一度お試しください');
  await page.unroute('**/api/share/*');

  const key = randomBytes(16);
  const issuedAt = Math.floor(Date.now() / 1000);
  await page.route('**/api/share/*/*', async route => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ status: 429, headers: { 'Retry-After': '60' } });
      return;
    }
    await route.continue();
  });
  await page.goto(`/?rate-limit#s1=${shareToken(issuedAt, key)}`);
  await expect(input).toHaveValue('');
  await expect(status).toHaveText('アクセスが集中しています。少し待ってから、元の共有リンクを開き直してください');
  await expect(page).toHaveURL(url => !url.hash);
  await page.unroute('**/api/share/*/*');
});

test('opening a share in the same tab clears the previous draft and undo history even on error', async ({ page, browserName }) => {
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  const copy = page.getByRole('button', { name: 'リンクをコピー' });
  const status = page.getByRole('status');

  await input.focus();
  await page.keyboard.insertText('前のタブの下書き');
  await expect(input).toHaveValue('前のタブの下書き');
  await expect(copy).toBeVisible();

  await page.evaluate(() => { location.hash = 's1=invalid'; });
  await expect(status).toHaveText('共有リンクを開けませんでした');
  await expect(input).toHaveValue('');
  await expect(copy).toBeHidden();

  if (browserName === 'chromium') {
    await input.focus();
    await input.press('ControlOrMeta+Z');
    await expect(input).toHaveValue('');
  }
});

test('retrying share link creation clears any previous error status while the new request is pending', async ({ page }) => {
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  const copy = page.getByRole('button', { name: 'リンクをコピー' });
  const status = page.getByRole('status');

  await page.route('**/api/share/*', async route => {
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 503 });
      return;
    }
    await route.continue();
  });
  await input.fill('再試行する本文');
  await copy.click();
  await expect(status).toHaveText('共有リンクを作れませんでした');
  await page.unroute('**/api/share/*');

  let releaseRetry;
  const retryPaused = new Promise(resolve => { releaseRetry = resolve; });
  await page.route('**/api/share/*', async route => {
    if (route.request().method() === 'POST') {
      await retryPaused;
      await route.continue();
      return;
    }
    await route.continue();
  });
  try {
    await copy.click();
    await expect(copy).toBeDisabled();
    await expect(status).toBeEmpty();
  } finally {
    releaseRetry();
  }
  await expect(copy).toBeEnabled();
  await page.unroute('**/api/share/*');
});

test('re-enables retry immediately on share failure even while a clipboard permission prompt stalls', async ({ page }) => {
  await page.addInitScript(() => {
    window.stalledClipboard = [];
    let calls = 0;
    navigator.clipboard.write = async ([item]) => {
      calls += 1;
      if (calls === 1) {
        await new Promise(resolve => window.stalledClipboard.push(resolve));
        return;
      }
      const blob = await item.getType('text/plain');
      window.retriedLink = await blob.text();
    };
  });

  await page.goto('/');
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  const copy = page.getByRole('button', { name: 'リンクをコピー' });
  const status = page.getByRole('status');

  let attempts = 0;
  await page.route('**/api/share/*', async route => {
    if (route.request().method() === 'POST') {
      attempts += 1;
      if (attempts === 1) {
        await route.fulfill({ status: 503 });
        return;
      }
    }
    await route.continue();
  });

  await input.fill('クリップボード待機中に失敗した本文');
  await copy.click();
  await page.waitForFunction(() => window.stalledClipboard.length === 1);
  await expect(status).toHaveText('共有リンクを作れませんでした');
  await expect(copy).toBeEnabled();

  await copy.click();
  await expect(status).toHaveText('リンクをコピーしました（7日間有効）');
  expect(await page.evaluate(() => window.retriedLink)).toContain('#s1=');

  await page.evaluate(() => window.stalledClipboard[0]());
  await expect(copy).toBeEnabled();
  await expect(status).toHaveText('リンクをコピーしました（7日間有効）');
  await page.unroute('**/api/share/*');
});

test('keyboard users keep focus on the copy button after sharing succeeds or fails', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Native clipboard permissions are granted in Chromium.');

  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  const copy = page.getByRole('button', { name: 'リンクをコピー' });
  const status = page.getByRole('status');

  let attempts = 0;
  await page.route('**/api/share/*', async route => {
    if (route.request().method() === 'POST') {
      attempts += 1;
      if (attempts === 1) {
        await route.fulfill({ status: 503 });
        return;
      }
    }
    await route.continue();
  });

  await input.fill('キーボードだけで共有する本文');
  await copy.focus();
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('共有リンクを作れませんでした');
  await expect(copy).toBeEnabled();
  await expect(copy).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(status).toHaveText('リンクをコピーしました（7日間有効）');
  await expect(copy).toBeEnabled();
  await expect(copy).toBeFocused();
  await page.unroute('**/api/share/*');
});

test('does not pull focus back to the copy button after the user moved on while sharing', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Native clipboard permissions are granted in Chromium.');

  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '文章', exact: true });
  const copy = page.getByRole('button', { name: 'リンクをコピー' });

  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/api/share/*', async route => {
    if (route.request().method() === 'POST') await held;
    await route.continue();
  });

  await input.fill('共有中に入力へ戻る本文');
  await copy.focus();
  await page.keyboard.press('Enter');
  await expect(copy).toBeDisabled();
  await input.focus();
  release();
  await expect(page.getByRole('status')).toHaveText('リンクをコピーしました（7日間有効）');
  await expect(copy).toBeEnabled();
  await expect(input).toBeFocused();
  await page.unroute('**/api/share/*');
});
