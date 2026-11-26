const axios = require('axios');
const { isDryRun } = require('./app-options');
const { toAbsoluteUrl } = require('./url-resolver');
const { log } = require('./utils');

// IndexNow is for added, updated or deleted URLs only (https://www.indexnow.org/faq), so the caller names
// them. This never reads the sitemap: a deleted page is no longer in it.
function groupBySite(sites, changed) {
  const groups = new Map();
  for (const value of String(changed || '').split(/\s+/).filter(Boolean)) {
    const { origin } = new URL(value);
    const site = sites.find((entry) => new URL(entry.baseUrl).origin === origin);
    if (!site) throw new Error(`${origin} is not a tracked site`);
    if (!groups.has(site)) groups.set(site, new Set());
    groups.get(site).add(toAbsoluteUrl(site.baseUrl, value));
  }
  return groups;
}

async function submitToIndexNow(sites, httpClient = axios, changed = process.env.INDEXNOW_URLS) {
  const dryRun = isDryRun();
  let groups;
  try {
    groups = groupBySite(sites, changed);
  } catch (error) {
    log('indexnow', `INDEXNOW_URLS needs absolute URLs on tracked sites, nothing submitted: ${error.message}`);
    return 1;
  }
  if (!groups.size) {
    log('indexnow', 'INDEXNOW_URLS is empty, nothing submitted; list the added, updated or deleted URLs');
    return 0;
  }

  const apiKey = process.env.INDEXNOW_API_KEY;
  if (!dryRun && !apiKey) {
    log('indexnow', 'INDEXNOW_API_KEY not set, skipping IndexNow');
    return 0;
  }
  if (!dryRun && !/^[a-zA-Z0-9-]{8,128}$/.test(apiKey)) {
    log('indexnow', 'Invalid INDEXNOW_API_KEY format');
    return 1;
  }

  log('indexnow', `Starting IndexNow submissions${dryRun ? ' (dry-run)' : ''}`);

  let failures = 0;

  for (const [site, listed] of groups) {
    const urls = [...listed];
    if (dryRun) {
      log('indexnow', `${site.name}: dry-run would submit ${urls.length} URLs: ${urls.join(' ')}`);
      continue;
    }

    const payload = {
      host: new URL(site.baseUrl).hostname,
      key: apiKey,
      keyLocation: new URL(`/${apiKey}.txt`, site.baseUrl).href,
      urlList: urls,
    };

    try {
      const keyResponse = await httpClient.get(payload.keyLocation, {
        responseType: 'text', timeout: 15000, maxRedirects: 0, maxContentLength: 1024,
      });
      if (keyResponse.status !== 200 || String(keyResponse.data).trim() !== apiKey) {
        throw new Error('IndexNow ownership file does not match the configured key');
      }
      for (let offset = 0; offset < urls.length; offset += 10000) {
        const urlList = urls.slice(offset, offset + 10000);
        const response = await httpClient.post('https://api.indexnow.org/IndexNow', { ...payload, urlList }, {
          headers: { 'Content-Type': 'application/json' }, timeout: 15000,
        });
        if (![200, 202].includes(response.status)) throw new Error(`Unexpected IndexNow status ${response.status}`);
        log('indexnow', `${site.name}: received ${urlList.length} URLs (status ${response.status}${response.status === 202 ? ', key validation pending' : ''}); indexing is not guaranteed`);
      }
    } catch (error) {
      failures++;
      const status = error.response?.status || 'N/A';
      log('indexnow', `${site.name}: failed (status ${status}): ${error.message}`);
    }
  }

  log('indexnow', 'IndexNow submissions completed');
  return failures;
}

module.exports = { submitToIndexNow };
