const fs = require('node:fs/promises');
const path = require('node:path');
const { google } = require('googleapis');
const { isDryRun } = require('./app-options');
const { loadServiceAccount, log } = require('./utils');

const DAY_MS = 86400000;
const LAG_DAYS = 3; // Search Console data is still settling for the most recent days
const WINDOW_DAYS = 28;
// The API returns rows ordered by clicks and cannot order by impressions, so fetch up to its per-request
// maximum and rank here. ponytail: one request; page with startRow if a site ever fills it.
const FETCH_LIMIT = 25000;
const DISPLAY_LIMIT = 25;
const OPPORTUNITY_MIN_IMPRESSIONS = Number(process.env.GSC_MIN_IMPRESSIONS) || 10; // these sites see ~25 impressions per 28 days; raise it once volume grows

const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

function buildWindows(now = Date.now(), days = WINDOW_DAYS) {
  const end = now - LAG_DAYS * DAY_MS;
  const previousEnd = end - days * DAY_MS;
  return {
    days,
    current: { startDate: iso(end - (days - 1) * DAY_MS), endDate: iso(end) },
    previous: { startDate: iso(previousEnd - (days - 1) * DAY_MS), endDate: iso(previousEnd) },
  };
}

// sc-domain:example.com for domain properties; otherwise the URL-prefix property.
function propertyUrl(site) {
  return site.gscProperty || `${new URL(site.baseUrl).origin}/`;
}

const byImpressions = (a, b) => b.impressions - a.impressions || b.clicks - a.clicks;

const SECTIONS = { total: '本期總計', previousTotal: '對照期總計', pages: '頁面', queries: '查詢詞' };

// ponytail: rows below site-average CTR are the rewrite shortlist; no seasonality or intent weighting.
function findOpportunities(rows, siteCtr) {
  return rows
    .filter((row) => row.impressions >= OPPORTUNITY_MIN_IMPRESSIONS && row.ctr < siteCtr)
    .sort(byImpressions)
    .slice(0, 10);
}

function renderReport(report) {
  const cell = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '&#124;').replace(/[\r\n]+/g, ' ');
  const pct = (value) => `${(value * 100).toFixed(2)}%`;
  const rowTable = (label, rows) => [
    `| ${label} | 點擊 | 曝光 | CTR | 平均排名 |`, '| --- | --- | --- | --- | --- |',
    ...rows.map((row) => `| ${cell(row.keys[0])} | ${row.clicks} | ${row.impressions} | ${pct(row.ctr)} | ${row.position.toFixed(1)} |`), '',
  ];

  const lines = ['# Search Console 成效報告', '', `產生時間：${report.generatedAt}`,
    `本期：${report.current.startDate} ~ ${report.current.endDate}（${report.days} 天）；對照期：${report.previous.startDate} ~ ${report.previous.endDate}`, '',
    `數字為 Google 實際曝光與點擊。最近約 ${LAG_DAYS} 天的資料尚未定案，已排除在本期之外。`,
    `查詢與頁面各取 API 回傳的最多 ${FETCH_LIMIT} 列（API 依點擊排序，且不保證回傳全部資料），再依曝光重新排序，排行顯示前 ${DISPLAY_LIMIT} 列。`, ''];

  for (const site of report.sites) {
    lines.push(`## ${cell(site.name)}`, '', `資源：${cell(site.siteUrl)}`, '');
    const errors = site.errors || {};
    const failed = Object.keys(errors);
    if (failed.length === Object.keys(SECTIONS).length) {
      lines.push(`查詢失敗：${cell([...new Set(Object.values(errors))].join('；'))}`, '');
      continue;
    }
    if (failed.length) lines.push(`部分查詢失敗：${failed.map((key) => `${SECTIONS[key]}（${cell(errors[key])}）`).join('、')}。其餘區段照常列出。`, '');

    const { total, previousTotal: before } = site;
    if (!failed.length && !total && !before) { lines.push('兩期都沒有任何曝光資料。', ''); continue; }

    const missing = (key) => (errors[key] ? '查詢失敗' : '無資料');
    const compare = (label, field, format, formatChange = format) => {
      const change = total && before ? total[field] - before[field] : undefined;
      return `| ${label} | ${total ? format(total[field]) : missing('total')} | ${before ? format(before[field]) : missing('previousTotal')} | ${change === undefined ? '-' : `${change >= 0 ? '+' : ''}${formatChange(change)}`} |`;
    };
    lines.push('| 指標 | 本期 | 對照期 | 變化 |', '| --- | --- | --- | --- |',
      compare('點擊', 'clicks', String),
      compare('曝光', 'impressions', String),
      compare('CTR', 'ctr', pct, (value) => `${(value * 100).toFixed(2)}pp`),
      compare('平均排名', 'position', (value) => value.toFixed(1)), '');

    if (site.queryOpportunities.length) {
      lines.push(`### 優先改寫：曝光 ≥ ${OPPORTUNITY_MIN_IMPRESSIONS} 但 CTR 低於全站平均（${pct(site.total.ctr)}）的查詢`, '', ...rowTable('查詢', site.queryOpportunities));
    }
    if (site.pageOpportunities.length) {
      lines.push('### 優先改寫：同條件的頁面（改 title 與 meta description）', '', ...rowTable('網址', site.pageOpportunities));
    }
    if (Math.max(site.queries.length, site.pages.length) >= FETCH_LIMIT) {
      lines.push(`注意：資料已達 ${FETCH_LIMIT} 列擷取上限，排行可能遺漏零點擊的查詢或頁面。`, '');
    }
    lines.push('### 曝光最高的查詢', '');
    if (errors.queries) lines.push(`查詢失敗：${cell(errors.queries)}`, '');
    else {
      const visible = site.queries.reduce((sum, row) => sum + row.impressions, 0);
      lines.push(`可見查詢 ${site.queries.length} 列，這些列的曝光合計 ${visible} 次；全站曝光 ${total ? `${total.impressions} 次` : missing('total')}。Google 可能因隱私或資料限制省略查詢詞，不能從差額推算搜尋詞。`, '');
      if (site.queries.length) lines.push(...rowTable('查詢', site.queries.slice(0, DISPLAY_LIMIT)));
    }
    lines.push('### 曝光最高的頁面', '', ...(errors.pages ? [`查詢失敗：${cell(errors.pages)}`, ''] : rowTable('網址', site.pages.slice(0, DISPLAY_LIMIT))));
  }
  return lines.join('\n');
}

async function fetchRows(client, siteUrl, range, dimensions) {
  const { data } = await client.searchanalytics.query({
    siteUrl,
    requestBody: { ...range, dimensions, rowLimit: dimensions.length ? FETCH_LIMIT : 1, type: 'web' },
  });
  return (data.rows || []).sort(byImpressions);
}

async function runSearchConsole(sites, { client, outputDir = 'reports', now = Date.now() } = {}) {
  const windows = buildWindows(now);
  const keyEnv = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;

  if (!client && (isDryRun() || !keyEnv)) {
    if (!keyEnv && !isDryRun()) log('gsc', 'GOOGLE_SERVICE_ACCOUNT_KEY not set, skipping Search Console');
    for (const site of sites) log('gsc', `${site.name}: would query ${propertyUrl(site)} for ${windows.current.startDate}~${windows.current.endDate}`);
    return 0;
  }

  if (!client) {
    let credentials;
    try {
      credentials = loadServiceAccount(keyEnv);
    } catch (error) {
      log('gsc', `Failed to parse service account key: ${error.message}`);
      return 1;
    }
    const auth = new google.auth.GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/webmasters.readonly'] });
    client = google.searchconsole({ version: 'v1', auth });
  }

  const report = { generatedAt: new Date(now).toISOString(), ...windows, sites: [] };
  let failures = 0;

  for (const site of sites) {
    const siteUrl = propertyUrl(site);
    const entry = { name: site.name, siteUrl, pages: [], queries: [], pageOpportunities: [], queryOpportunities: [] };
    const requests = [
      ['total', windows.current, []],
      ['previousTotal', windows.previous, []],
      ['pages', windows.current, ['page']],
      ['queries', windows.current, ['query']],
    ];
    // Settled one by one: a failed request must not throw away the sections that did come back.
    const results = await Promise.allSettled(requests.map(([, range, dimensions]) => fetchRows(client, siteUrl, range, dimensions)));
    const errors = {};
    results.forEach(({ status, value, reason }, index) => {
      const [key, , dimensions] = requests[index];
      if (status === 'rejected') errors[key] = reason.errors?.[0]?.message || reason.message;
      else entry[key] = dimensions.length ? value : value[0];
    });

    const failed = Object.keys(errors).length;
    if (failed) {
      failures++;
      entry.errors = errors;
      const message = [...new Set(Object.values(errors))].join('; ');
      const hint = /permission|not have access/i.test(message) ? '（確認服務帳戶已在 Search Console 加為此資源的使用者）' : '';
      log('gsc', `${site.name}: ${failed}/${requests.length} queries failed: ${message}${hint}`);
    }
    if (entry.total) {
      entry.pageOpportunities = findOpportunities(entry.pages, entry.total.ctr);
      entry.queryOpportunities = findOpportunities(entry.queries, entry.total.ctr);
      log('gsc', `${site.name}: ${entry.total.clicks} clicks / ${entry.total.impressions} impressions, CTR ${(entry.total.ctr * 100).toFixed(2)}%`);
    } else if (!failed) log('gsc', `${site.name}: no data for ${siteUrl}`);
    report.sites.push(entry);
  }

  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(path.join(outputDir, 'gsc.json'), JSON.stringify(report, null, 2) + '\n');
  await fs.writeFile(path.join(outputDir, 'gsc.md'), renderReport(report));
  log('gsc', `Reports saved in ${outputDir}`);
  return failures;
}

module.exports = { buildWindows, propertyUrl, findOpportunities, renderReport, runSearchConsole };
