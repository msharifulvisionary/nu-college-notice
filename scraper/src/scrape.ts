import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import * as cheerio from 'cheerio';
import { createClient } from '@supabase/supabase-js';

interface SelectorConfig {
  row_selector?: string;
  item?: string;
  date_selector?: string;
  date?: string;
  title_selector?: string;
  title?: string;
  link_selector?: string;
  link?: string;
  note?: string;
  proxy_url?: string;
  custom_headers?: Record<string, string>;
}

interface CollegeRow {
  id: string;
  name: string;
  notice_url: string;
  selector_config: SelectorConfig;
  is_active: boolean;
  telegram_chat_id?: string | null;
  telegram_thread_id?: number | null;
  consecutive_failures?: number | null;
}

interface ScrapedNotice {
  title: string;
  link: string;
  date?: string;
}

interface NoticeInsertRow {
  college_id: string;
  title: string;
  link: string;
  date: string | null;
  published_at?: string | null;
  content_hash: string;
  notified: boolean;
  notified_at: string | null;
}

const SUPABASE_URL = process.env.SUPABASE_URL?.trim();
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
const ENV_TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
const ENV_TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID?.trim() || '';

const SCRAPE_MODE = (process.env.SCRAPE_MODE || 'normal').trim().toLowerCase();
const TEST_COLLEGE_ID = (process.env.TEST_COLLEGE_ID || '').trim();
const TEST_RUN_ID = (process.env.TEST_RUN_ID || '').trim();

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('[Scraper] Missing required env vars: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
});

interface TelegramSubscription {
  chat_id: string;
  name?: string;
  keywords: string[];
  created_at?: string;
}

interface UpcomingDeadlineEntry {
  notice_link: string;
  college_id: string;
  college_name: string;
  title: string;
  link: string;
  deadline_date: string; // YYYY-MM-DD (Asia/Dhaka)
  reminded_days: number[];
  chat_id?: string | null;
  thread_id?: number | null;
}

interface TelegramRuntimeConfig {
  botToken: string;
  chatId: string;
  telegramThreadId: number | null;
  lastDailyDigestDate: string;
  lastLogCleanupDate: string;
  autoScanEnabled: boolean;
  subscriptions: TelegramSubscription[];
  upcomingDeadlines: UpcomingDeadlineEntry[];
}

interface TelegramTarget {
  botToken: string;
  chatId: string;
  threadId?: number;
}

interface CachedNoticeAttachmentItem {
  kind: 'pdf' | 'image';
  url: string;
}

interface CachedNoticeAttachmentRecord {
  attachments: CachedNoticeAttachmentItem[];
  textExcerpt: string | null;
  pageTitle?: string | null;
}

class HttpStatusError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

async function loadTelegramConfig(): Promise<TelegramRuntimeConfig> {
  let dbToken = '';
  let dbChatId = '';
  let dbThreadId: number | null = null;
  let lastDailyDigestDate = '';
  let lastLogCleanupDate = '';
  let autoScanEnabled = true;
  let subscriptions: TelegramSubscription[] = [];
  let upcomingDeadlines: UpcomingDeadlineEntry[] = [];

  try {
    const { data, error } = await supabase
      .from('settings')
      .select('key, value')
      .in('key', [
        'telegram_bot_token',
        'telegram_chat_id',
        'telegram_thread_id',
        'last_daily_digest_date',
        'last_log_cleanup_date',
        'auto_scan_enabled',
        'telegram_subscriptions',
        'upcoming_deadlines',
      ]);

    if (error) {
      console.warn(`[Settings] Could not read settings table (${error.message}); using env fallback.`);
    } else if (data) {
      for (const row of data) {
        if (row.key === 'telegram_bot_token' && typeof row.value === 'string') {
          dbToken = row.value.trim();
        }
        if (row.key === 'telegram_chat_id' && typeof row.value === 'string') {
          dbChatId = row.value.trim();
        }
        if (row.key === 'telegram_thread_id' && typeof row.value === 'string' && row.value.trim()) {
          const parsedThread = Number(row.value.trim());
          if (Number.isInteger(parsedThread) && parsedThread > 0) {
            dbThreadId = parsedThread;
          }
        }
        if (row.key === 'last_daily_digest_date' && typeof row.value === 'string') {
          lastDailyDigestDate = row.value.trim();
        }
        if (row.key === 'last_log_cleanup_date' && typeof row.value === 'string') {
          lastLogCleanupDate = row.value.trim();
        }
        if (row.key === 'auto_scan_enabled' && typeof row.value === 'string') {
          autoScanEnabled = row.value.trim().toLowerCase() !== 'false';
        }
        if (row.key === 'telegram_subscriptions' && typeof row.value === 'string' && row.value.trim()) {
          try {
            const parsed = JSON.parse(row.value);
            if (Array.isArray(parsed)) {
              subscriptions = parsed;
            }
          } catch {
            // ignore malformed JSON
          }
        }
        if (row.key === 'upcoming_deadlines' && typeof row.value === 'string' && row.value.trim()) {
          try {
            const parsed = JSON.parse(row.value);
            if (Array.isArray(parsed)) {
              upcomingDeadlines = parsed;
            }
          } catch {
            // ignore malformed JSON
          }
        }
      }
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Settings] Settings query exception (${message}); using env fallback.`);
  }

  return {
    botToken: dbToken || ENV_TELEGRAM_BOT_TOKEN,
    chatId: dbChatId || ENV_TELEGRAM_CHAT_ID,
    telegramThreadId: dbThreadId,
    lastDailyDigestDate,
    lastLogCleanupDate,
    autoScanEnabled,
    subscriptions,
    upcomingDeadlines,
  };
}

const BENGALI_DIGITS_MAP: Record<string, string> = {
  '০': '0',
  '১': '1',
  '২': '2',
  '৩': '3',
  '৪': '4',
  '৫': '5',
  '৬': '6',
  '৭': '7',
  '৮': '8',
  '৯': '9',
};

const NOTICE_MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  জানু: 1,
  জানুয়ারি: 1,
  জানুয়ারি: 1,
  feb: 2,
  february: 2,
  ফেব্রু: 2,
  ফেব্রুয়ারি: 2,
  ফেব্রুয়ারি: 2,
  mar: 3,
  march: 3,
  মার্চ: 3,
  apr: 4,
  april: 4,
  এপ্রিল: 4,
  may: 5,
  মে: 5,
  jun: 6,
  june: 6,
  জুন: 6,
  jul: 7,
  july: 7,
  জুলাই: 7,
  aug: 8,
  august: 8,
  আগস্ট: 8,
  অগাস্ট: 8,
  sep: 9,
  sept: 9,
  september: 9,
  সেপ্টেম্বর: 9,
  oct: 10,
  october: 10,
  অক্টোবর: 10,
  nov: 11,
  november: 11,
  নভেম্বর: 11,
  dec: 12,
  december: 12,
  ডিসেম্বর: 12,
};

const SCRAPER_MONTH_PATTERN_SOURCE =
  '(?:জানুয়ারি|জানুয়ারি|জানু|ফেব্রুয়ারি|ফেব্রুয়ারি|ফেব্রু|মার্চ|এপ্রিল|মে|জুন|জুলাই|আগস্ট|অগাস্ট|সেপ্টেম্বর|অক্টোবর|নভেম্বর|ডিসেম্বর|january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)';

function cleanExtractedNoticeDate(rawDate?: string | null): string {
  if (!rawDate) return '';
  const trimmed = rawDate.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';

  // ১. YYYY-MM-DD বা YYYY/MM/DD
  const isoMatch = trimmed.match(
    /(?:^|[^0-9০-৯])([0-9০-৯]{4}[-/][0-9০-৯]{1,2}[-/][0-9০-৯]{1,2})(?=$|[^0-9০-৯])/
  );
  if (isoMatch?.[1]) return isoMatch[1].trim();

  // ২. DD-MM-YYYY বা DD/MM/YYYY বা DD.MM.YYYY
  const dmyMatch = trimmed.match(
    /(?:^|[^0-9০-৯])([0-9০-৯]{1,2}[-/.][0-9০-৯]{1,2}[-/.][0-9০-৯]{4})(?=$|[^0-9০-৯])/
  );
  if (dmyMatch?.[1]) return dmyMatch[1].trim();

  // ৩. DD Month[,] YYYY (বাংলা বা ইংরেজি মাস)
  const dmyWordRegex = new RegExp(
    `(?:^|[^0-9০-৯])([0-9০-৯]{1,2}(?:\\s*(?:st|nd|rd|th|ই|শে|লা|রা|ঠা))?\\s+${SCRAPER_MONTH_PATTERN_SOURCE}[,\\s]+[0-9০-৯]{4})(?=$|[^0-9০-৯])`,
    'i'
  );
  const dmyWordMatch = trimmed.match(dmyWordRegex);
  if (dmyWordMatch?.[1]) return dmyWordMatch[1].replace(/\s+/g, ' ').trim();

  // ৪. Month DD[,] YYYY
  const mdyWordRegex = new RegExp(
    `(${SCRAPER_MONTH_PATTERN_SOURCE}\\s+[0-9০-৯]{1,2}(?:st|nd|rd|th)?[,\\s]+[0-9০-৯]{4})(?=$|[^0-9০-৯])`,
    'i'
  );
  const mdyWordMatch = trimmed.match(mdyWordRegex);
  if (mdyWordMatch?.[1]) return mdyWordMatch[1].replace(/\s+/g, ' ').trim();

  return trimmed;
}

function parseNoticePublishedAt(rawDate?: string | null, orderIndex = 0): string {
  const fallbackMs = Date.now() - orderIndex * 1000;
  if (!rawDate) return new Date(fallbackMs).toISOString();

  const normalizedExtracted = cleanExtractedNoticeDate(rawDate) || rawDate;
  const cleaned = normalizedExtracted
    .replace(/[০-৯]/g, (d) => BENGALI_DIGITS_MAP[d] || d)
    .replace(/(\d+)(st|nd|rd|th|ই|শে|লা|রা|ঠা)(?=$|[^a-z0-9])/gi, '$1')
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return new Date(fallbackMs).toISOString();

  const buildMs = (year: number, month: number, day: number): number | null => {
    if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    const ms = Date.parse(
      `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(
        2,
        '0'
      )}T18:00:00+06:00`
    );
    return Number.isNaN(ms) ? null : ms - orderIndex * 1000;
  };

  const isoMatch = cleaned.match(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (isoMatch) {
    const ms = buildMs(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    if (ms !== null) return new Date(ms).toISOString();
  }

  const dmyMatch = cleaned.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/);
  if (dmyMatch) {
    const first = Number(dmyMatch[1]);
    const second = Number(dmyMatch[2]);
    const year = Number(dmyMatch[3]);
    const day = second > 12 ? second : first;
    const month = second > 12 ? first : second;
    const ms = buildMs(year, month, day);
    if (ms !== null) return new Date(ms).toISOString();
  }

  const tokens = cleaned.toLowerCase().split(/[\s-]+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const month = NOTICE_MONTH_MAP[tokens[i]];
    if (!month) continue;
    const prevNum = i > 0 ? Number(tokens[i - 1]) : NaN;
    const nextNum = i + 1 < tokens.length ? Number(tokens[i + 1]) : NaN;
    const next2Num = i + 2 < tokens.length ? Number(tokens[i + 2]) : NaN;

    if (Number.isInteger(prevNum) && prevNum >= 1 && prevNum <= 31 && Number.isInteger(nextNum) && nextNum >= 1990) {
      const ms = buildMs(nextNum, month, prevNum);
      if (ms !== null) return new Date(ms).toISOString();
    }
    if (Number.isInteger(nextNum) && nextNum >= 1 && nextNum <= 31 && Number.isInteger(next2Num) && next2Num >= 1990) {
      const ms = buildMs(next2Num, month, nextNum);
      if (ms !== null) return new Date(ms).toISOString();
    }
  }

  const nativeMs = Date.parse(cleaned);
  return new Date(Number.isNaN(nativeMs) ? fallbackMs : nativeMs - orderIndex * 1000).toISOString();
}

function generateNoticeHash(title: string, link: string): string {
  const normalizedTitle = title.trim().toLowerCase();
  const normalizedLink = link.trim().toLowerCase();
  return crypto
    .createHash('sha256')
    .update(`${normalizedTitle}|${normalizedLink}`)
    .digest('hex');
}

function extractNoticesFromHtml(
  html: string,
  baseUrl: string,
  selectorConfig: SelectorConfig = {}
): { notices: ScrapedNotice[]; totalMatched: number } {
  const $ = cheerio.load(html);

  const rowSelector = selectorConfig.row_selector || selectorConfig.item || 'table tbody tr';
  const titleSelector = selectorConfig.title_selector || selectorConfig.title || 'td:nth-child(3)';
  const linkSelector = selectorConfig.link_selector || selectorConfig.link || 'td:nth-child(4) a, a';
  const dateSelector = selectorConfig.date_selector || selectorConfig.date || 'td:nth-child(2)';

  const notices: ScrapedNotice[] = [];
  const seenLinks = new Set<string>();

  const normalizeAbsoluteLink = (rawHref: string): string => {
    const trimmed = rawHref.trim();
    try {
      return new URL(trimmed, baseUrl).href;
    } catch {
      return trimmed;
    }
  };

  // Tier 1: Configured / default table row selectors
  $(rowSelector).each((_, el) => {
    const $row = $(el);

    let title = titleSelector ? $row.find(titleSelector).text().trim() : '';
    if (!title) {
      title = $row.find('a').first().text().trim() || $row.text().trim();
    }
    title = title.replace(/\s+/g, ' ').trim();

    let href = linkSelector ? $row.find(linkSelector).first().attr('href') || '' : '';
    if (!href) {
      $row.find('a').each((__, aEl) => {
        const aHref = $(aEl).attr('href');
        const aText = $(aEl).text().toLowerCase();
        if (aHref && !href) {
          href = aHref;
        }
        if (aHref && (aText.includes('view') || aText.includes('দেখুন'))) {
          href = aHref;
        }
      });
    }

    if (!title || !href) return;

    const absoluteLink = normalizeAbsoluteLink(href);
    if (seenLinks.has(absoluteLink)) return;
    seenLinks.add(absoluteLink);

    const rawDateText = dateSelector
      ? $row.find(dateSelector).text().replace(/\s+/g, ' ').trim()
      : '';
    const dateText = cleanExtractedNoticeDate(rawDateText);

    notices.push({
      title,
      link: absoluteLink,
      date: dateText || undefined,
    });
  });

  // Tier 2: Classic fallback selectors for non-standard table/list notice layouts
  if (notices.length === 0) {
    $('.notice-list .notice-item, .notice-item, ul.list-group li, table tr').each((_, el) => {
      const $row = $(el);
      if ($row.closest('nav, header, footer').length > 0) return;
      if ($row.find('th').length > 0 && $row.find('td').length === 0) return;

      const $link = $row.find('a[href]').first();
      const rawHref = ($link.attr('href') || '').trim();
      if (!rawHref || rawHref === '#' || rawHref.startsWith('javascript:')) return;

      const title = ($link.text().trim() || $row.text().trim()).replace(/\s+/g, ' ').trim();
      if (!title || title.length < 4) return;

      const absoluteLink = normalizeAbsoluteLink(rawHref);
      if (seenLinks.has(absoluteLink)) return;
      seenLinks.add(absoluteLink);

      const rawDateText = $row
        .find('.date, time, td:first-child, td:nth-child(2)')
        .first()
        .text()
        .replace(/\s+/g, ' ')
        .trim();
      const dateText = cleanExtractedNoticeDate(rawDateText);
      notices.push({
        title,
        link: absoluteLink,
        date: dateText && dateText !== title ? dateText : undefined,
      });
    });
  }

  // Tier 3: Modern card / SPA semantic notice links (e.g., <a href="/notice/..."><h3>...</h3></a>)
  if (notices.length === 0) {
    const genericActionRegex =
      /^(বিস্তারিত(\s*পড়ুন|\s*দেখুন)?|read\s*more|view(\s*more)?|see\s*more|দেখুন|ডাউনলোড(\s*করুন)?|download|pdf|click\s*here|সকল\s*নোটিশ(\s*দেখুন)?)$/i;
    const noticeHrefRegex =
      /(\/notices?\/|[?&](notice|notice_id|circular|slug)=|\.pdf(\?|$)|drive\.google\.com|res\.cloudinary\.com)/i;
    const nonNoticePathRegex =
      /^\/(about|college-history|contact|teachers?|staff|routines?|exam-routines?|syllabus|books?|pdf-books|gallery|admission|login|admin|faq|reviews?|donation|emergency|campus-map|notes?|lectures?|experiments?|merit|attendance|subject-list|subject-index|physics-tools|physics-formula|fun-features)/i;
    const dateValueRegex =
      /(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|[০-৯]{1,4}[-/\s][০-৯অ-হ]+|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b)/i;

    let baseOrigin = '';
    try {
      baseOrigin = new URL(baseUrl).origin;
    } catch {
      baseOrigin = '';
    }

    $('a[href]').each((_, el) => {
      const $link = $(el);
      if ($link.closest('nav, header, footer, [role="navigation"]').length > 0) return;

      const rawHref = ($link.attr('href') || '').trim();
      if (
        !rawHref ||
        rawHref === '#' ||
        rawHref.startsWith('#') ||
        rawHref.startsWith('javascript:') ||
        rawHref.startsWith('mailto:') ||
        rawHref.startsWith('tel:')
      ) {
        return;
      }

      const absoluteLink = normalizeAbsoluteLink(rawHref);
      let linkPathname = '';
      try {
        linkPathname = new URL(absoluteLink).pathname;
      } catch {
        linkPathname = '';
      }

      if (
        absoluteLink === baseUrl ||
        nonNoticePathRegex.test(linkPathname) ||
        (baseOrigin &&
          (absoluteLink === `${baseOrigin}/` ||
            absoluteLink === `${baseOrigin}/notices` ||
            absoluteLink === `${baseOrigin}/notice`))
      ) {
        return;
      }

      const $card = $link.closest(
        'article, li, tr, div[class*="rounded"], div[class*="card"], div[class*="border"], div[class*="shadow"]'
      );

      const headingInLink = $link.find('h1, h2, h3, h4').first().text().replace(/\s+/g, ' ').trim();
      let title = (headingInLink || $link.text()).replace(/\s+/g, ' ').trim();

      if (!title || genericActionRegex.test(title)) {
        const cardTitle = $card
          .find('h1, h2, h3, h4, .title, [class*="title"]')
          .first()
          .text()
          .replace(/\s+/g, ' ')
          .trim();
        if (cardTitle && !genericActionRegex.test(cardTitle)) {
          title = cardTitle;
        }
      }

      const isStrongNoticeHref = noticeHrefRegex.test(absoluteLink);
      const inNoticeContainer =
        $link.closest('[class*="notice"], [id*="notice"]').length > 0 ||
        Boolean(headingInLink && $card.length > 0 && /নোটিশ|notice/i.test($card.text()));
      if (!isStrongNoticeHref && !inNoticeContainer) return;
      if (!title || title.length < 6 || genericActionRegex.test(title)) return;

      if (seenLinks.has(absoluteLink)) return;
      seenLinks.add(absoluteLink);

      let dateText = '';
      if ($card.length > 0) {
        const explicitDate = $card
          .find('time, .date, [class*="date"]')
          .first()
          .text()
          .replace(/\s+/g, ' ')
          .trim();
        if (explicitDate && explicitDate !== title && explicitDate.length <= 45) {
          dateText = cleanExtractedNoticeDate(explicitDate);
        } else {
          $card.find('span, div, p').each((__, spanEl) => {
            if (dateText) return;
            const $candEl = $(spanEl);
            // একাধিক নেস্টেড চাইল্ড থাকা আউটার র‍্যাপার স্কিপ করা হচ্ছে যাতে শিরোনাম/ক্রমিক নং তারিখের সাথে না জোড়ে
            if ($candEl.children('div, p, h1, h2, h3, h4, a').length > 0) return;
            const candidate = $candEl.text().replace(/\s+/g, ' ').trim();
            if (
              candidate &&
              candidate !== title &&
              !candidate.includes(title) &&
              candidate.length >= 6 &&
              candidate.length <= 42 &&
              dateValueRegex.test(candidate)
            ) {
              dateText = cleanExtractedNoticeDate(candidate);
            }
          });
        }
      }

      notices.push({
        title,
        link: absoluteLink,
        date: dateText || undefined,
      });
    });
  }

  return {
    notices: notices.slice(0, 20),
    totalMatched: notices.length,
  };
}

function looksLikeSpaHtml(html: string): boolean {
  const lower = html.toLowerCase();
  const hasSpaMount =
    lower.includes('id="root"') ||
    lower.includes("id='root'") ||
    lower.includes('id="app"') ||
    lower.includes('id="__next"') ||
    lower.includes('id="__nuxt"');
  const hasModuleScript = lower.includes('type="module"') || lower.includes("type='module'");

  const $ = cheerio.load(html);
  $('script, style, noscript').remove();
  const visibleTextLength = $('body').text().replace(/\s+/g, ' ').trim().length;

  return hasSpaMount || (hasModuleScript && visibleTextLength < 300);
}

const BROWSER_USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
];

function buildProxyFetchUrl(proxyTemplate: string, targetUrl: string): string {
  const trimmed = proxyTemplate.trim();
  if (!trimmed) return targetUrl;
  if (trimmed.includes('{url}')) {
    return trimmed.replace(/\{url\}/g, encodeURIComponent(targetUrl));
  }
  if (trimmed.endsWith('=') || trimmed.endsWith('?')) {
    return `${trimmed}${encodeURIComponent(targetUrl)}`;
  }
  return `${trimmed.replace(/\/+$/, '')}/${targetUrl}`;
}

interface NodeHttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Buffer;
  finalUrl: string;
}

const RELAXABLE_TLS_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function extractErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const e = err as { code?: unknown; cause?: unknown; name?: unknown };
  if (typeof e.code === 'string' && e.code) return e.code;
  if (e.cause && typeof e.cause === 'object') {
    const c = e.cause as { code?: unknown; name?: unknown };
    if (typeof c.code === 'string' && c.code) return c.code;
    if (typeof c.name === 'string' && c.name) return c.name;
  }
  return typeof e.name === 'string' ? e.name : '';
}

function formatReadableFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err instanceof HttpStatusError) return err.message;

  const code = extractErrorCode(err);
  const lowerMsg = err.message.toLowerCase();
  const causeMsg =
    err.cause instanceof Error
      ? err.cause.message
      : typeof err.cause === 'string'
        ? err.cause
        : '';
  const combined = `${lowerMsg} ${causeMsg.toLowerCase()} ${code.toLowerCase()}`;

  if (
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'ETIMEDOUT' ||
    err.name === 'AbortError' ||
    combined.includes('timeout') ||
    combined.includes('timed out')
  ) {
    return `সার্ভার সময়মতো রেসপন্স করেনি (${code || 'TIMEOUT'})`;
  }
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || combined.includes('econnreset') || combined.includes('disconnected')) {
    return `সার্ভার কানেকশন বিচ্ছিন্ন করেছে (${code || 'ECONNRESET'})`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `কলেজের ওয়েবসাইট ঠিকানা পাওয়া যায়নি (${code})`;
  }
  if (code === 'ECONNREFUSED') {
    return `সার্ভার কানেকশন গ্রহণ করেনি (${code})`;
  }
  if (RELAXABLE_TLS_CODES.has(code) || combined.includes('certificate') || combined.includes('ssl')) {
    return `কলেজ সার্ভারের SSL সার্টিফিকেট ত্রুটি (${code || 'TLS_ERROR'})`;
  }
  if (lowerMsg === 'fetch failed' && (causeMsg || code)) {
    return `${causeMsg || 'নেটওয়ার্ক কানেকশন ব্যর্থ'}${code ? ` (${code})` : ''}`;
  }
  return err.message;
}

function decompressHttpBody(raw: Buffer, contentEncoding: string): Buffer {
  const enc = contentEncoding.toLowerCase();
  try {
    if (enc.includes('br')) return zlib.brotliDecompressSync(raw);
    if (enc.includes('gzip')) return zlib.gunzipSync(raw);
    if (enc.includes('deflate')) return zlib.inflateSync(raw);
  } catch {
    // fallback to raw bytes if server lied about Content-Encoding
  }
  return raw;
}

function nodeHttpRequestOnce(
  targetUrl: string,
  options: {
    headers: Record<string, string>;
    timeoutMs: number;
    maxBytes?: number;
    rejectUnauthorized?: boolean;
    forceHttp1?: boolean;
    family?: 4 | 6;
  },
  redirectsLeft = 5
): Promise<NodeHttpResponse> {
  return new Promise((resolve, reject) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(targetUrl);
    } catch {
      reject(new Error(`Invalid URL: ${targetUrl}`));
      return;
    }

    const isHttps = parsedUrl.protocol === 'https:';
    const client = isHttps ? https : http;
    const maxBytes = options.maxBytes ?? 30 * 1024 * 1024;
    let settled = false;

    const finishErr = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const req = client.request(
      parsedUrl,
      {
        method: 'GET',
        headers: {
          'Accept-Encoding': 'gzip, deflate, br',
          Connection: 'close',
          ...options.headers,
        },
        timeout: options.timeoutMs,
        ...(options.family ? { family: options.family } : {}),
        ...(isHttps
          ? {
              rejectUnauthorized: options.rejectUnauthorized ?? true,
              ...(options.forceHttp1 ? { ALPNProtocols: ['http/1.1'] } : {}),
            }
          : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const statusText = res.statusMessage || '';
        const location = res.headers.location;

        if (
          location &&
          [301, 302, 303, 307, 308].includes(status) &&
          redirectsLeft > 0
        ) {
          res.resume();
          try {
            const nextUrl = new URL(location, parsedUrl).href;
            settled = true;
            nodeHttpRequestOnce(nextUrl, options, redirectsLeft - 1).then(resolve, reject);
          } catch (redirErr) {
            finishErr(redirErr instanceof Error ? redirErr : new Error(String(redirErr)));
          }
          return;
        }

        const chunks: Buffer[] = [];
        let receivedBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          receivedBytes += buf.length;
          if (receivedBytes > maxBytes) {
            req.destroy();
            finishErr(new Error(`Response exceeded max limit (${maxBytes} bytes)`));
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(hardTimer);
          const normHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') normHeaders[k.toLowerCase()] = v;
            else if (Array.isArray(v)) normHeaders[k.toLowerCase()] = v.join(', ');
          }
          const rawBody = Buffer.concat(chunks);
          const body = decompressHttpBody(rawBody, normHeaders['content-encoding'] || '');
          resolve({
            status,
            statusText,
            headers: normHeaders,
            body,
            finalUrl: parsedUrl.href,
          });
        });

        res.on('error', (err) => {
          clearTimeout(hardTimer);
          finishErr(err instanceof Error ? err : new Error(String(err)));
        });
      }
    );

    const hardTimer = setTimeout(() => {
      req.destroy(Object.assign(new Error(`Request timed out after ${options.timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    }, options.timeoutMs + 1500);

    req.on('timeout', () => {
      req.destroy(Object.assign(new Error(`Socket timed out after ${options.timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    });

    req.on('error', (err) => {
      clearTimeout(hardTimer);
      finishErr(err instanceof Error ? err : new Error(String(err)));
    });

    req.end();
  });
}

async function nodeHttpRequestWithTlsFallback(
  targetUrl: string,
  options: {
    headers: Record<string, string>;
    timeoutMs: number;
    maxBytes?: number;
    forceHttp1?: boolean;
    family?: 4 | 6;
  }
): Promise<NodeHttpResponse> {
  try {
    return await nodeHttpRequestOnce(targetUrl, { ...options, rejectUnauthorized: true });
  } catch (err) {
    const code = extractErrorCode(err);
    if (RELAXABLE_TLS_CODES.has(code)) {
      console.warn(`[TLS Fallback] Retrying ${targetUrl} with relaxed certificate check (${code})`);
      return await nodeHttpRequestOnce(targetUrl, { ...options, rejectUnauthorized: false });
    }
    throw err;
  }
}

async function fetchHtmlWithDetails(
  targetUrl: string,
  selectorConfig: SelectorConfig = {}
): Promise<{ ok: true; status: number; html: string; finalUrl: string } | { ok: false; status: number; statusText: string }> {
  const customHeaders =
    selectorConfig.custom_headers && typeof selectorConfig.custom_headers === 'object'
      ? selectorConfig.custom_headers
      : {};
  const proxyTemplate = (
    selectorConfig.proxy_url ||
    process.env.SCRAPER_PROXY_URL ||
    ''
  ).trim();

  let originHeader = '';
  try {
    originHeader = new URL(targetUrl).origin + '/';
  } catch {
    originHeader = '';
  }

  let lastStatus = 0;
  let lastStatusText = 'NetworkError';
  let lastError: unknown = null;

  // ধাপ ১: দ্রুত নেটিভ fetch (১০ সেকেন্ড) — স্বাভাবিক ফাস্ট সাইটের জন্য
  {
    const ua = BROWSER_USER_AGENTS[0];
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
      const response = await fetch(targetUrl, {
        method: 'GET',
        headers: {
          'User-Agent': ua,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'bn-BD,bn;q=0.9,en-US;q=0.8,en;q=0.7',
          'Cache-Control': 'no-cache',
          ...(originHeader ? { Referer: originHeader } : {}),
          ...customHeaders,
        },
        signal: controller.signal,
      });

      if (response.ok) {
        const html = await response.text();
        return {
          ok: true,
          status: response.status,
          html,
          finalUrl: response.url || targetUrl,
        };
      }

      lastStatus = response.status;
      lastStatusText = response.statusText;

      const bodyPreview = (await response.text().catch(() => ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
      console.warn(
        `[Fetch Attempt 1/3] url=${targetUrl} status=${response.status} statusText="${response.statusText}" bodyPreview="${bodyPreview}"`
      );

      // 404 হলে সাথে সাথে SPA fallback-এ যেতে দেবো
      if (response.status === 404) {
        return { ok: false, status: 404, statusText: response.statusText };
      }
      if (response.status !== 403 && response.status !== 429 && response.status < 500) {
        return { ok: false, status: response.status, statusText: response.statusText };
      }
    } catch (err: unknown) {
      lastError = err;
      console.warn(
        `[Fetch Attempt 1/3 Failed] url=${targetUrl} error="${formatReadableFetchError(err)}"`
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // ধাপ ২ ও ৩: node:https/http ফলব্যাক (undici-র ১০ সেকেন্ড connectTimeout সীমা এড়িয়ে ৩৫-৪২ সেকেন্ড + IPv4 + HTTP/1.1 + gzip)
  for (let attempt = 1; attempt < 3; attempt++) {
    await new Promise((r) => setTimeout(r, 900 * attempt));
    const ua = BROWSER_USER_AGENTS[(attempt + Math.floor(Math.random() * BROWSER_USER_AGENTS.length)) % BROWSER_USER_AGENTS.length];
    const timeoutMs = attempt === 1 ? 35000 : 42000;

    try {
      const res = await nodeHttpRequestWithTlsFallback(targetUrl, {
        headers: {
          'User-Agent': ua,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'bn-BD,bn;q=0.9,en-US;q=0.8,en;q=0.7',
          'Cache-Control': 'no-cache',
          ...(attempt === 1 && originHeader ? { Referer: originHeader } : {}),
          ...customHeaders,
        },
        timeoutMs,
        forceHttp1: true,
        family: 4,
      });

      if (res.status >= 200 && res.status < 300) {
        return {
          ok: true,
          status: res.status,
          html: res.body.toString('utf8'),
          finalUrl: res.finalUrl || targetUrl,
        };
      }

      lastStatus = res.status;
      lastStatusText = res.statusText;
      console.warn(
        `[Fetch Attempt ${attempt + 1}/3] url=${targetUrl} status=${res.status} statusText="${res.statusText}"`
      );

      if (res.status === 404) {
        return { ok: false, status: 404, statusText: res.statusText };
      }
      if (res.status !== 403 && res.status !== 429 && res.status < 500) {
        return { ok: false, status: res.status, statusText: res.statusText };
      }
    } catch (err: unknown) {
      lastError = err;
      console.warn(
        `[Fetch Attempt ${attempt + 1}/3 Failed] url=${targetUrl} error="${formatReadableFetchError(err)}"`
      );
    }
  }

  // প্রক্সি URL দেওয়া থাকলে এবং সরাসরি ব্লক/ফেইল হলে প্রক্সি ফলব্যাক চেষ্টা করা হবে
  if (proxyTemplate) {
    const proxiedUrl = buildProxyFetchUrl(proxyTemplate, targetUrl);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    try {
      console.log(`[Proxy Fallback] Trying proxy for ${targetUrl}...`);
      const proxyRes = await fetch(proxiedUrl, {
        method: 'GET',
        headers: {
          'User-Agent': BROWSER_USER_AGENTS[0],
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          ...customHeaders,
        },
        signal: controller.signal,
      });
      if (proxyRes.ok) {
        const html = await proxyRes.text();
        return {
          ok: true,
          status: proxyRes.status,
          html,
          finalUrl: targetUrl,
        };
      }
    } catch (proxyErr) {
      console.warn(`[Proxy Fallback Failed] ${formatReadableFetchError(proxyErr)}`);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  if (lastStatus > 0) {
    return { ok: false, status: lastStatus, statusText: lastStatusText };
  }

  throw lastError instanceof Error ? lastError : new Error('Failed to fetch college page');
}

async function renderSpaWithPlaywright(
  targetUrl: string,
  options?: { spaOriginUrl?: string; timeoutMs?: number }
): Promise<{ html: string; finalUrl: string }> {
  const { chromium } = await import('playwright');
  const launchArgs = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'];
  const candidateExecutables = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p && fs.existsSync(p)));

  let browser;
  if (candidateExecutables.length > 0) {
    try {
      browser = await chromium.launch({
        executablePath: candidateExecutables[0],
        headless: true,
        args: launchArgs,
      });
    } catch {
      browser = await chromium.launch({
        headless: true,
        args: launchArgs,
      });
    }
  } else {
    browser = await chromium.launch({
      headless: true,
      args: launchArgs,
    });
  }

  try {
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      locale: 'bn-BD',
      ignoreHTTPSErrors: true,
    });
    const page = await context.newPage();

    const entryUrl = options?.spaOriginUrl || targetUrl;
    const gotoTimeout = options?.timeoutMs ?? 30000;
    await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: gotoTimeout });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

    await page
      .waitForFunction(
        () => (document.body?.innerText || '').replace(/\s+/g, ' ').trim().length > 80,
        { timeout: 8000 }
      )
      .catch(() => {});

    if (options?.spaOriginUrl) {
      const parsedTarget = new URL(targetUrl);
      const targetPathname = parsedTarget.pathname;
      const targetPathAndSearch = `${parsedTarget.pathname}${parsedTarget.search}${parsedTarget.hash}`;

      // প্রথমে পেজের কোনো SPA <a href="/notices"> লিংকে ক্লিক করার চেষ্টা করা হচ্ছে
      const clickedRoute = await page.evaluate((pathname) => {
        const normalizedTarget = pathname.replace(/\/+$/, '') || '/';
        const anchors = Array.from(document.querySelectorAll('a[href]'));
        for (const anchor of anchors) {
          const href = anchor.getAttribute('href') || '';
          try {
            const resolved = new URL(href, window.location.origin);
            const normalizedHref = resolved.pathname.replace(/\/+$/, '') || '/';
            if (resolved.origin === window.location.origin && normalizedHref === normalizedTarget) {
              (anchor as HTMLAnchorElement).click();
              return true;
            }
          } catch {
            // ignore malformed href
          }
        }
        return false;
      }, targetPathname);

      if (!clickedRoute) {
        await page.evaluate((nextPath) => {
          window.history.pushState({}, '', nextPath);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }, targetPathAndSearch);
      }

      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(1500);
    } else {
      await page.waitForTimeout(1000);
    }

    const html = await page.content();
    return {
      html,
      finalUrl: page.url() || targetUrl,
    };
  } finally {
    await browser.close();
  }
}

async function scrapeCollegeNotices(
  noticeUrl: string,
  selectorConfig: SelectorConfig = {}
): Promise<{ notices: ScrapedNotice[]; totalMatched: number }> {
  try {
    const fetchResult = await fetchHtmlWithDetails(noticeUrl, selectorConfig);

    if (!fetchResult.ok) {
      // যদি নির্দিষ্ট কোনো পাথ (যেমন /notices) 404 দেয়, কিন্তু মূল ডোমেইন (/) একটি সক্রিয় SPA হয়,
      // তবে হেডলেস ব্রাউজারে মূল সাইট খুলে ক্লায়েন্ট-সাইড রাউটিং দিয়ে নোটিশ পড়া হবে
      if (fetchResult.status === 404) {
        const parsed = new URL(noticeUrl);
        if (parsed.pathname && parsed.pathname !== '/') {
          const originUrl = `${parsed.origin}/`;
          const originRes = await fetchHtmlWithDetails(originUrl, selectorConfig).catch(() => null);
          if (originRes && originRes.ok && looksLikeSpaHtml(originRes.html)) {
            console.log(
              `[SPA Fallback] "${noticeUrl}" returned 404, but "${originUrl}" is an active SPA. Rendering via Playwright...`
            );
            const rendered = await renderSpaWithPlaywright(noticeUrl, { spaOriginUrl: originUrl });
            return extractNoticesFromHtml(rendered.html, rendered.finalUrl, selectorConfig);
          }
        }
      }

      // ৪0৩ বা ৪২৯ বা ৫0৩ WAF ব্লক করলে আসল হেডলেস ক্রোম দিয়ে এক বার চেষ্টা করা হবে
      if (fetchResult.status === 403 || fetchResult.status === 429 || fetchResult.status === 503) {
        console.log(
          `[Browser Fallback] Direct fetch got HTTP ${fetchResult.status} for ${noticeUrl}. Trying Playwright...`
        );
        try {
          const rendered = await renderSpaWithPlaywright(noticeUrl);
          const parsedBrowser = extractNoticesFromHtml(
            rendered.html,
            rendered.finalUrl,
            selectorConfig
          );
          if (parsedBrowser.notices.length > 0) {
            return parsedBrowser;
          }
        } catch (pwErr) {
          console.warn(
            `[Browser Fallback Failed] ${pwErr instanceof Error ? pwErr.message : String(pwErr)}`
          );
        }
      }

      throw new HttpStatusError(
        fetchResult.status,
        `HTTP ${fetchResult.status} ${fetchResult.statusText}`
      );
    }

    const staticParsed = extractNoticesFromHtml(
      fetchResult.html,
      fetchResult.finalUrl,
      selectorConfig
    );

    if (staticParsed.notices.length > 0) {
      return staticParsed;
    }

    // স্ট্যাটিক HTML-এ কোনো নোটিশ না পেলে এবং পেজটি JS/React SPA হলে Playwright দিয়ে রেন্ডার করা হবে
    if (looksLikeSpaHtml(fetchResult.html)) {
      console.log(
        `[SPA Render] Static HTML had 0 notices and looks like a JS SPA (${noticeUrl}). Rendering via Playwright...`
      );
      const rendered = await renderSpaWithPlaywright(noticeUrl);
      return extractNoticesFromHtml(rendered.html, rendered.finalUrl, selectorConfig);
    }

    return staticParsed;
  } catch (err: unknown) {
    // নেটওয়ার্ক/টাইমআউট/TLS এররে সরাসরি fetch ব্যর্থ হলে আসল হেডলেস ক্রোম (BoringSSL) দিয়ে শেষ চেষ্টা
    if (!(err instanceof HttpStatusError)) {
      console.log(
        `[Browser Network Fallback] Direct HTTP failed (${formatReadableFetchError(err)}) for ${noticeUrl}. Trying Playwright...`
      );
      try {
        const rendered = await renderSpaWithPlaywright(noticeUrl, { timeoutMs: 45000 });
        const parsedBrowser = extractNoticesFromHtml(
          rendered.html,
          rendered.finalUrl,
          selectorConfig
        );
        if (parsedBrowser.notices.length > 0) {
          console.log(
            `[Browser Network Fallback] Success via Playwright (${parsedBrowser.notices.length} notices)`
          );
          return parsedBrowser;
        }
      } catch (pwErr) {
        console.warn(
          `[Browser Network Fallback Failed] ${pwErr instanceof Error ? pwErr.message : String(pwErr)}`
        );
      }
    }

    if (err instanceof Error) {
      const errWithCause = err as Error & { cause?: unknown };
      const causeDetails = errWithCause.cause
        ? errWithCause.cause instanceof Error
          ? {
              name: errWithCause.cause.name,
              message: errWithCause.cause.message,
              code: (errWithCause.cause as Error & { code?: string }).code,
              errno: (errWithCause.cause as Error & { errno?: unknown }).errno,
              syscall: (errWithCause.cause as Error & { syscall?: string }).syscall,
              hostname: (errWithCause.cause as Error & { hostname?: string }).hostname,
            }
          : errWithCause.cause
        : undefined;

      console.error('[Fetch Failed Details]', {
        url: noticeUrl,
        name: err.name,
        message: err.message,
        readable: formatReadableFetchError(err),
        timedOut: err.name === 'AbortError',
        cause: causeDetails ?? null,
      });
    } else {
      console.error('[Fetch Failed Details]', { url: noticeUrl, error: String(err) });
    }

    if (err instanceof HttpStatusError) throw err;
    throw new Error(formatReadableFetchError(err));
  }
}

function classifyNoticeAlertTags(title: string): { isUrgent: boolean; tags: string[] } {
  const lower = title.toLowerCase();
  const tags: string[] = [];

  if (lower.includes('ফরম') || lower.includes('ফর্ম') || lower.includes('form')) {
    tags.push('[ফরম পূরণ]');
  }
  if (lower.includes('রুটিন') || lower.includes('সময়সূচী') || lower.includes('সময়সূচী') || lower.includes('routine') || lower.includes('schedule')) {
    tags.push('[পরীক্ষার রুটিন]');
  }
  if (lower.includes('ফলাফল') || lower.includes('ফল') || lower.includes('result')) {
    tags.push('[ফলাফল]');
  }
  if (lower.includes('ভর্তি') || lower.includes('admission')) {
    tags.push('[ভর্তি]');
  }
  if (lower.includes('স্থগিত') || lower.includes('বাতিল') || lower.includes('postponed')) {
    tags.push('[স্থগিত]');
  }
  if ((lower.includes('পরীক্ষা') || lower.includes('exam')) && !tags.includes('[পরীক্ষার রুটিন]')) {
    tags.push('[পরীক্ষা]');
  }

  const isUrgent =
    lower.includes('জরুরি') ||
    lower.includes('অতি জরুরি') ||
    lower.includes('urgent') ||
    lower.includes('স্থগিত') ||
    lower.includes('বাতিল') ||
    lower.includes('সংশোধিত') ||
    lower.includes('সময় বৃদ্ধি') ||
    lower.includes('সময় বৃদ্ধি') ||
    lower.includes('বর্ধিত') ||
    tags.includes('[ফরম পূরণ]') ||
    tags.includes('[পরীক্ষার রুটিন]') ||
    tags.includes('[ফলাফল]');

  return { isUrgent, tags: tags.slice(0, 3) };
}

function formatTelegramMessage(
  collegeName: string,
  notice: ScrapedNotice,
  deadlineIso?: string | null
): string {
  const { isUrgent, tags } = classifyNoticeAlertTags(notice.title);
  const tagText = tags.join(' ');
  let tagLine = '';
  if (isUrgent && tagText) {
    tagLine = `🚨 জরুরি · ${tagText}\n`;
  } else if (isUrgent) {
    tagLine = '🚨 জরুরি\n';
  } else if (tagText) {
    tagLine = `🏷️ ${tagText}\n`;
  }

  const dateLine = notice.date ? `\n📅 তারিখ: ${notice.date}` : '';
  const deadlineLine = deadlineIso ? `\n⏳ শেষ তারিখ: ${deadlineIso}` : '';

  return `${tagLine}🔔 নতুন নোটিশ — ${collegeName}${dateLine}${deadlineLine}\n\n📌 ${notice.title}\n🔗 ${notice.link}`;
}

interface ParsedChatTarget {
  chatId: string;
  threadId?: number;
}

function parseTelegramTargets(
  raw: string | null | undefined,
  fallbackThreadId?: number | null
): ParsedChatTarget[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const list: ParsedChatTarget[] = [];
  const validFallback =
    typeof fallbackThreadId === 'number' && Number.isInteger(fallbackThreadId) && fallbackThreadId > 0
      ? fallbackThreadId
      : undefined;

  for (const part of raw.split(/[,\n]+/)) {
    const clean = part.trim().replace(/^\./, '');
    if (!clean) continue;

    let chatId = clean;
    let threadId = validFallback;
    const topicMatch = clean.match(/^(-?\d+|@[a-zA-Z0-9_]+)[#:\/](\d+)$/);
    if (topicMatch) {
      chatId = topicMatch[1];
      const parsedTopic = Number(topicMatch[2]);
      if (Number.isInteger(parsedTopic) && parsedTopic > 0) {
        threadId = parsedTopic;
      }
    }

    const dedupeKey = `${chatId}#${threadId ?? ''}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      list.push({ chatId, ...(threadId ? { threadId } : {}) });
    }
  }
  return list;
}

function parseChatIdList(raw: string | null | undefined): string[] {
  return parseTelegramTargets(raw).map((t) => t.chatId);
}

function resolveCollegeTelegramTargets(
  college: CollegeRow,
  globalConfig: TelegramRuntimeConfig
): TelegramTarget[] {
  const collegeThreadId =
    typeof college.telegram_thread_id === 'number' && college.telegram_thread_id > 0
      ? college.telegram_thread_id
      : undefined;

  // কাস্টম Chat ID দেওয়া থাকলে কখনোই ডিফল্ট global telegramThreadId সেখানে পাঠানো হবে না,
  // কারণ ভিন্ন গ্রুপ/চ্যানেলে ওই Topic ID না থাকায় Telegram "message thread not found" এরর দেয়।
  const customTargets = parseTelegramTargets(college.telegram_chat_id, collegeThreadId);
  if (customTargets.length > 0) {
    return customTargets.map((t) => ({
      botToken: globalConfig.botToken,
      chatId: t.chatId,
      ...(t.threadId ? { threadId: t.threadId } : {}),
    }));
  }

  // যদি কাস্টম Chat ID না দেওয়া থাকে কিন্তু কলেজের Topic ID দেওয়া থাকে,
  // তাহলে ডিফল্ট সুপারগ্রুপ Chat ID-র ওই নির্দিষ্ট টপিকে মেসেজ যাবে
  const globalThreadFallback = collegeThreadId ?? globalConfig.telegramThreadId ?? undefined;
  const globalTargets = parseTelegramTargets(globalConfig.chatId, globalThreadFallback);
  return globalTargets.map((t) => ({
    botToken: globalConfig.botToken,
    chatId: t.chatId,
    ...(collegeThreadId ? { threadId: collegeThreadId } : t.threadId ? { threadId: t.threadId } : {}),
  }));
}

async function sendTelegramTextMessage(
  text: string,
  target: TelegramTarget
): Promise<{ ok: boolean; error?: string }> {
  if (!target.botToken || !target.chatId) {
    return {
      ok: false,
      error: 'Telegram bot token or chat ID is not configured (checked college/settings/env)',
    };
  }

  const cleanChatId = target.chatId.replace(/^\./, '');
  const endpoint = `https://api.telegram.org/bot${target.botToken}/sendMessage`;

  const payload: Record<string, unknown> = {
    chat_id: cleanChatId,
    text,
    disable_web_page_preview: false,
  };

  if (target.threadId) {
    payload.message_thread_id = target.threadId;
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });

    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.description || `HTTP ${res.status}` };
    }

    return { ok: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

interface DownloadedAttachment {
  kind: 'pdf' | 'image';
  buffer: ArrayBuffer;
  filename: string;
  contentType: string;
}

function normalizeAttachmentUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const driveFileMatch = trimmed.match(/https?:\/\/drive\.google\.com\/file\/d\/([^/]+)/i);
  if (driveFileMatch?.[1]) {
    return `https://drive.google.com/uc?export=download&id=${driveFileMatch[1]}`;
  }
  const driveOpenMatch = trimmed.match(/https?:\/\/drive\.google\.com\/open\?id=([^&]+)/i);
  if (driveOpenMatch?.[1]) {
    return `https://drive.google.com/uc?export=download&id=${driveOpenMatch[1]}`;
  }
  return trimmed;
}

function looksLikePdfUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.toLowerCase();
    return pathname.endsWith('.pdf') || (parsed.hostname.includes('drive.google.com') && parsed.search.includes('export=download'));
  } catch {
    return rawUrl.toLowerCase().includes('.pdf');
  }
}

function looksLikeImageUrl(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    return /\.(jpg|jpeg|png|webp|gif)$/.test(pathname);
  } catch {
    return /\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(rawUrl);
  }
}

function buildSafeAttachmentFilename(
  title: string,
  sourceUrl: string,
  kind: 'pdf' | 'image',
  contentType: string
): string {
  const defaultExt =
    kind === 'pdf'
      ? 'pdf'
      : contentType.includes('png')
        ? 'png'
        : contentType.includes('webp')
          ? 'webp'
          : contentType.includes('gif')
            ? 'gif'
            : 'jpg';

  try {
    const urlPath = new URL(sourceUrl).pathname;
    const baseName = urlPath.split('/').pop() || '';
    const allowedPattern = kind === 'pdf' ? /\.pdf$/i : /\.(jpg|jpeg|png|webp|gif)$/i;
    if (allowedPattern.test(baseName) && baseName.length <= 80) {
      return baseName.replace(/[^a-zA-Z0-9._-]/g, '_');
    }
  } catch {
    // fallback below
  }

  const asciiSlug = title
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 40);
  return `${asciiSlug || 'notice'}.${defaultExt}`;
}

function extractAttachmentsFromDetailHtml(html: string, detailUrl: string): string[] {
  const $ = cheerio.load(html);
  const pdfCandidates: string[] = [];
  const imageCandidates: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (list: string[], rawHref: string | undefined) => {
    if (!rawHref) return;
    const trimmed = rawHref.trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('javascript:') || trimmed === '#') {
      return;
    }
    try {
      const abs = normalizeAttachmentUrl(new URL(trimmed, detailUrl).href);
      if (!seen.has(abs)) {
        seen.add(abs);
        list.push(abs);
      }
    } catch {
      // ignore invalid URL
    }
  };

  // ১. PDF ও ডাউনলোডযোগ্য ডকুমেন্ট লিংক খোঁজা (main / article / content অগ্রাধিকার)
  const $scope = $('main, article, [class*="notice"], [class*="detail"], #root').first();
  const $root = $scope.length > 0 ? $scope : $('body');

  $root.find('a[href], iframe[src], embed[src], object[data]').each((_, el) => {
    const $el = $(el);
    if ($el.closest('nav, header, footer').length > 0) return;
    const urlAttr = $el.attr('href') || $el.attr('src') || $el.attr('data');
    if (!urlAttr) return;

    const lower = urlAttr.toLowerCase();
    const isDownload = $el.is('[download]') || /ডাউনলোড|download|pdf|পিডিএফ/i.test($el.text());
    if (
      lower.includes('.pdf') ||
      lower.includes('drive.google.com') ||
      (lower.includes('res.cloudinary.com') && (lower.includes('/raw/') || lower.includes('.pdf'))) ||
      (isDownload && (looksLikePdfUrl(urlAttr) || looksLikeImageUrl(urlAttr)))
    ) {
      if (looksLikeImageUrl(urlAttr)) {
        pushCandidate(imageCandidates, urlAttr);
      } else {
        pushCandidate(pdfCandidates, urlAttr);
      }
    }
  });

  // ২. ডিটেইল পেইজের ভেতরের নোটিশ স্ক্যান ছবি (JPG/PNG/WebP) খোঁজা
  $root.find('img[src]').each((_, el) => {
    const $img = $(el);
    if ($img.closest('nav, header, footer').length > 0) return;
    const src = ($img.attr('src') || '').trim();
    if (!src || src.startsWith('data:image/svg')) return;

    const lowerSrc = src.toLowerCase();
    const lowerAlt = ($img.attr('alt') || '').toLowerCase();
    const widthAttr = Number($img.attr('width') || 0);
    const heightAttr = Number($img.attr('height') || 0);
    if ((widthAttr > 0 && widthAttr < 80) || (heightAttr > 0 && heightAttr < 80)) return;
    if (
      lowerSrc.includes('logo') ||
      lowerSrc.includes('icon') ||
      lowerSrc.includes('favicon') ||
      lowerSrc.includes('avatar') ||
      lowerSrc.endsWith('.svg') ||
      lowerAlt.includes('logo')
    ) {
      return;
    }

    pushCandidate(imageCandidates, src);
  });

  // ৩. যদি নির্দিষ্ট কন্টেইনারে কিছু না মেলে, তাহলে পুরো body এবং স্ক্রিপ্ট/অ্যাট্রিবিউট থেকে খোঁজা
  if (pdfCandidates.length === 0 && imageCandidates.length === 0 && $scope.length > 0) {
    $('body')
      .find('a[href], iframe[src], embed[src], object[data]')
      .each((_, el) => {
        const $el = $(el);
        if ($el.closest('nav, header, footer').length > 0) return;
        const urlAttr = $el.attr('href') || $el.attr('src') || $el.attr('data');
        if (!urlAttr) return;
        const lower = urlAttr.toLowerCase();
        if (lower.includes('.pdf') || lower.includes('drive.google.com')) {
          pushCandidate(pdfCandidates, urlAttr);
        }
      });
  }

  if (pdfCandidates.length === 0 && imageCandidates.length === 0) {
    const rawMediaRegex =
      /(https?:\/\/[^\s"'<>\\]+\.(?:pdf|jpg|jpeg|png|webp)(?:\?[^\s"'<>\\]*)?|\/[^\s"'<>\\]*(?:uploads?|files?|notices?|documents?|attachments?|media)\/[^\s"'<>\\]+\.(?:pdf|jpg|jpeg|png|webp))/gi;
    let m: RegExpExecArray | null;
    while ((m = rawMediaRegex.exec(html)) !== null) {
      const candidate = m[1];
      if (!candidate) continue;
      if (/logo|icon|favicon|avatar/i.test(candidate)) continue;
      if (/\.pdf(\?|$)/i.test(candidate)) {
        pushCandidate(pdfCandidates, candidate);
      } else {
        pushCandidate(imageCandidates, candidate);
      }
    }
  }

  return [...pdfCandidates, ...imageCandidates];
}

async function saveNoticeAttachmentCacheEntries(
  entries: Record<string, CachedNoticeAttachmentRecord>
): Promise<void> {
  const keys = Object.keys(entries);
  if (keys.length === 0) return;

  try {
    const { data } = await supabase
      .from('settings')
      .select('value')
      .eq('key', 'notice_attachments_cache')
      .maybeSingle();

    let currentMap: Record<string, CachedNoticeAttachmentRecord> = {};
    if (data?.value && typeof data.value === 'string') {
      try {
        const parsed = JSON.parse(data.value);
        if (parsed && typeof parsed === 'object') {
          currentMap = parsed as Record<string, CachedNoticeAttachmentRecord>;
        }
      } catch {
        currentMap = {};
      }
    }

    const merged: Record<string, CachedNoticeAttachmentRecord> = {
      ...currentMap,
      ...entries,
    };

    const allKeys = Object.keys(merged);
    if (allKeys.length > 200) {
      const trimmed: Record<string, CachedNoticeAttachmentRecord> = {};
      for (const k of allKeys.slice(-200)) {
        trimmed[k] = merged[k];
      }
      await supabase.from('settings').upsert(
        {
          key: 'notice_attachments_cache',
          value: JSON.stringify(trimmed),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
      );
    } else {
      await supabase.from('settings').upsert(
        {
          key: 'notice_attachments_cache',
          value: JSON.stringify(merged),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
      );
    }
  } catch (err: unknown) {
    console.warn(
      `[Attachment Cache] Save skipped: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function tryDownloadDirectAttachment(
  targetUrl: string,
  title: string
): Promise<DownloadedAttachment | null> {
  const normalizedUrl = normalizeAttachmentUrl(targetUrl);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  const ua =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

  try {
    const res = await fetch(normalizedUrl, {
      method: 'GET',
      headers: {
        'User-Agent': ua,
      },
      signal: controller.signal,
    });

    if (res.ok) {
      const finalUrl = res.url || normalizedUrl;
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const isPdf = contentType.includes('application/pdf') || (!contentType.includes('text/html') && looksLikePdfUrl(finalUrl));
      const isImage =
        (contentType.startsWith('image/') && !contentType.includes('svg')) ||
        (!contentType.includes('text/html') && looksLikeImageUrl(finalUrl));

      if (!isPdf && !isImage) return null;

      const kind: 'pdf' | 'image' = isPdf ? 'pdf' : 'image';
      const maxBytes = kind === 'pdf' ? 20 * 1024 * 1024 : 10 * 1024 * 1024;
      const contentLengthHeader = res.headers.get('content-length');
      if (contentLengthHeader && Number(contentLengthHeader) > maxBytes) {
        console.warn(`[Attachment] Skipping oversized ${kind} (${contentLengthHeader} bytes): ${finalUrl}`);
        return null;
      }

      const buffer = await res.arrayBuffer();
      if (buffer.byteLength === 0 || buffer.byteLength > maxBytes) {
        return null;
      }

      return {
        kind,
        buffer,
        contentType: isPdf ? 'application/pdf' : contentType || 'image/jpeg',
        filename: buildSafeAttachmentFilename(title, finalUrl, kind, contentType),
      };
    }
  } catch (err: unknown) {
    console.warn(`[Attachment] Fast fetch failed (${formatReadableFetchError(err)}), retrying via node:https: ${targetUrl}`);
  } finally {
    clearTimeout(timeoutId);
  }

  // ধীরগতির সরকারি সার্ভারের PDF/ছবির জন্য node:https ফলব্যাক (৩০ সেকেন্ড)
  try {
    const fallbackRes = await nodeHttpRequestWithTlsFallback(normalizedUrl, {
      headers: { 'User-Agent': ua },
      timeoutMs: 30000,
      maxBytes: 20 * 1024 * 1024,
      forceHttp1: true,
      family: 4,
    });
    if (fallbackRes.status < 200 || fallbackRes.status >= 300) return null;

    const finalUrl = fallbackRes.finalUrl || normalizedUrl;
    const contentType = (fallbackRes.headers['content-type'] || '').toLowerCase();
    const isPdf =
      contentType.includes('application/pdf') ||
      (!contentType.includes('text/html') && looksLikePdfUrl(finalUrl));
    const isImage =
      (contentType.startsWith('image/') && !contentType.includes('svg')) ||
      (!contentType.includes('text/html') && looksLikeImageUrl(finalUrl));

    if (!isPdf && !isImage) return null;

    const kind: 'pdf' | 'image' = isPdf ? 'pdf' : 'image';
    const maxBytes = kind === 'pdf' ? 20 * 1024 * 1024 : 10 * 1024 * 1024;
    if (fallbackRes.body.length === 0 || fallbackRes.body.length > maxBytes) {
      return null;
    }

    const arrayBuf = fallbackRes.body.buffer.slice(
      fallbackRes.body.byteOffset,
      fallbackRes.body.byteOffset + fallbackRes.body.byteLength
    ) as ArrayBuffer;

    return {
      kind,
      buffer: arrayBuf,
      contentType: isPdf ? 'application/pdf' : contentType || 'image/jpeg',
      filename: buildSafeAttachmentFilename(title, finalUrl, kind, contentType),
    };
  } catch (fallbackErr: unknown) {
    console.warn(`[Attachment] Fallback download failed (${formatReadableFetchError(fallbackErr)}): ${targetUrl}`);
    return null;
  }
}

function extractTextFromPdfBuffer(buffer: ArrayBuffer): string {
  try {
    const raw = Buffer.from(buffer);
    const latin = raw.toString('latin1');
    const chunks: string[] = [];

    // FlateDecode স্ট্রিম থেকে টেক্সট ডিকম্প্রেস করার হালকা বিশুদ্ধ Node প্রচেষ্টা
    const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let match: RegExpExecArray | null;
    let streamCount = 0;
    while ((match = streamRegex.exec(latin)) !== null && streamCount < 12) {
      streamCount += 1;
      const bodyStr = match[1];
      if (!bodyStr || bodyStr.length > 1024 * 1024) continue;
      const sliceBuf = Buffer.from(bodyStr, 'latin1');
      let decoded = '';
      try {
        decoded = zlib.inflateSync(sliceBuf).toString('utf8');
      } catch {
        decoded = bodyStr;
      }
      const textTokens = decoded.match(/\(([^()\\]{2,180})\)/g);
      if (textTokens) {
        chunks.push(
          textTokens.map((t) => t.slice(1, -1)).join(' ')
        );
      }
    }

    if (chunks.length === 0) {
      const plainTokens = latin.match(/\(([^()\\]{3,160})\)/g);
      if (plainTokens) {
        chunks.push(plainTokens.slice(0, 200).map((t) => t.slice(1, -1)).join(' '));
      }
    }

    return chunks.join(' ').replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

function toAsciiDigits(text: string): string {
  return text.replace(/[০-৯]/g, (d) => BENGALI_DIGITS_MAP[d] || d);
}

function extractDeadlineIsoFromText(text: string): string | null {
  if (!text) return null;
  const normalized = toAsciiDigits(text).replace(/\s+/g, ' ');

  const deadlineCueRegex =
    /(শেষ\s*তারিখ|শেষ\s*সময়|সর্বশেষ\s*তারিখ|শেষ\s*দিন|আবেদনের\s*শেষ|জমা\s*দেওয়ার\s*শেষ|পর্যন্ত|last\s*date|deadline)[^.\n]{0,80}/gi;

  const todayDhaka = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(
    new Date()
  );
  const todayMs = Date.parse(`${todayDhaka}T00:00:00+06:00`);
  const maxFutureMs = todayMs + 180 * 24 * 60 * 60 * 1000;

  let match: RegExpExecArray | null;
  while ((match = deadlineCueRegex.exec(normalized)) !== null) {
    const snippet = match[0];
    const parsedIso = parseNoticePublishedAt(snippet, 0);
    if (!parsedIso) continue;
    const ms = Date.parse(parsedIso);
    if (Number.isNaN(ms)) continue;
    // আজ বা আগামী ১৮০ দিনের মধ্যে থাকা যৌক্তিক ডেডলাইন নেওয়া হবে
    if (ms >= todayMs - 24 * 60 * 60 * 1000 && ms <= maxFutureMs) {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(new Date(ms));
    }
  }

  return null;
}

async function fetchDetailHtmlAndText(
  noticeLink: string,
  selectorConfig: SelectorConfig = {}
): Promise<{
  detailHtml: string;
  detailFinalUrl: string;
  extractedText: string;
  candidates: string[];
} | null> {
  const normalizedUrl = normalizeAttachmentUrl(noticeLink);
  const pageFetch = await fetchHtmlWithDetails(normalizedUrl, selectorConfig).catch(() => null);
  let detailHtml = '';
  let detailFinalUrl = normalizedUrl;

  if (pageFetch && pageFetch.ok) {
    if (looksLikeSpaHtml(pageFetch.html)) {
      const rendered = await renderSpaWithPlaywright(normalizedUrl).catch(() => null);
      if (rendered) {
        detailHtml = rendered.html;
        detailFinalUrl = rendered.finalUrl;
      }
    } else {
      detailHtml = pageFetch.html;
      detailFinalUrl = pageFetch.finalUrl;
    }
  } else if (pageFetch && !pageFetch.ok && pageFetch.status === 404) {
    const parsed = new URL(normalizedUrl);
    if (parsed.pathname && parsed.pathname !== '/') {
      const originUrl = `${parsed.origin}/`;
      const originRes = await fetchHtmlWithDetails(originUrl, selectorConfig).catch(() => null);
      if (originRes && originRes.ok && looksLikeSpaHtml(originRes.html)) {
        const rendered = await renderSpaWithPlaywright(normalizedUrl, {
          spaOriginUrl: originUrl,
        }).catch(() => null);
        if (rendered) {
          detailHtml = rendered.html;
          detailFinalUrl = rendered.finalUrl;
        }
      }
    }
  }

  if (!detailHtml) return null;

  const $detail = cheerio.load(detailHtml);
  $detail('script, style, nav, header, footer').remove();
  const extractedText = $detail('body').text().replace(/\s+/g, ' ').trim().slice(0, 6000);
  const candidates = extractAttachmentsFromDetailHtml(detailHtml, detailFinalUrl);

  return { detailHtml, detailFinalUrl, extractedText, candidates };
}

function buildCacheRecordFromCandidates(
  candidates: string[],
  extractedText: string,
  pageTitle?: string
): CachedNoticeAttachmentRecord | null {
  const items: CachedNoticeAttachmentItem[] = candidates.slice(0, 8).map((url) => ({
    kind: looksLikeImageUrl(url) ? 'image' : 'pdf',
    url,
  }));
  const cleanExcerpt = extractedText ? extractedText.slice(0, 1200) : null;
  if (items.length === 0 && !cleanExcerpt) return null;
  return {
    attachments: items,
    textExcerpt: cleanExcerpt,
    ...(pageTitle ? { pageTitle: pageTitle.slice(0, 200) } : {}),
  };
}

async function resolveNoticeAttachmentAndText(
  noticeLink: string,
  title: string,
  selectorConfig: SelectorConfig = {}
): Promise<{ attachment: DownloadedAttachment | null; extractedText: string }> {
  const normalizedUrl = normalizeAttachmentUrl(noticeLink);
  let extractedText = '';

  // ১. সরাসরি PDF বা Image লিংক হলে প্রথমে সেটি ডাউনলোডের চেষ্টা
  if (looksLikePdfUrl(normalizedUrl) || looksLikeImageUrl(normalizedUrl)) {
    const directMedia = await tryDownloadDirectAttachment(normalizedUrl, title);
    if (directMedia) {
      if (directMedia.kind === 'pdf') {
        extractedText = extractTextFromPdfBuffer(directMedia.buffer);
      }
      await saveNoticeAttachmentCacheEntries({
        [noticeLink]: {
          attachments: [{ kind: directMedia.kind, url: normalizedUrl }],
          textExcerpt: extractedText ? extractedText.slice(0, 1200) : null,
          pageTitle: title,
        },
      });
      return { attachment: directMedia, extractedText };
    }
  }

  // ২. ডিটেইল পেইজ HTML/SPA থেকে সংযুক্ত PDF বা ছবি ও টেক্সট খুঁজে বের করা এবং প্রিভিউর জন্য ক্যাশ করা
  try {
    const detail = await fetchDetailHtmlAndText(noticeLink, selectorConfig);
    if (!detail) return { attachment: null, extractedText };

    extractedText = detail.extractedText;
    const cacheRecord = buildCacheRecordFromCandidates(detail.candidates, extractedText, title);
    if (cacheRecord) {
      await saveNoticeAttachmentCacheEntries({
        [noticeLink]: cacheRecord,
        ...(normalizedUrl !== noticeLink ? { [normalizedUrl]: cacheRecord } : {}),
      });
    }

    for (const candidateUrl of detail.candidates.slice(0, 4)) {
      const media = await tryDownloadDirectAttachment(candidateUrl, title);
      if (media) {
        if (media.kind === 'pdf') {
          const pdfTxt = extractTextFromPdfBuffer(media.buffer);
          if (pdfTxt) extractedText = `${extractedText} ${pdfTxt}`.trim();
        }
        return { attachment: media, extractedText };
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[Attachment] Detail inspection skipped (${msg}): ${noticeLink}`);
  }

  return { attachment: null, extractedText };
}

async function sendTelegramMultipartMedia(
  method: 'sendDocument' | 'sendPhoto',
  fieldName: 'document' | 'photo',
  attachment: DownloadedAttachment,
  caption: string,
  target: TelegramTarget
): Promise<{ ok: boolean; error?: string }> {
  const cleanChatId = target.chatId.replace(/^\./, '');
  const formData = new FormData();
  formData.append('chat_id', cleanChatId);
  if (target.threadId) {
    formData.append('message_thread_id', String(target.threadId));
  }
  formData.append('caption', caption);
  formData.append(
    fieldName,
    new Blob([attachment.buffer], { type: attachment.contentType }),
    attachment.filename
  );

  try {
    const tgRes = await fetch(`https://api.telegram.org/bot${target.botToken}/${method}`, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(30000),
    });
    const tgJson = (await tgRes.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (tgRes.ok && tgJson.ok) {
      return { ok: true };
    }
    return { ok: false, error: tgJson.description || `HTTP ${tgRes.status}` };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function deliverPreparedNoticeToTarget(
  fullText: string,
  attachment: DownloadedAttachment | null,
  target: TelegramTarget
): Promise<{ ok: boolean; deliveryType: 'pdf' | 'photo' | 'text'; error?: string }> {
  if (!target.botToken || !target.chatId) {
    return {
      ok: false,
      deliveryType: 'text',
      error: 'Telegram bot token or chat ID is not configured',
    };
  }

  if (attachment) {
    const caption = fullText.length > 1000 ? `${fullText.slice(0, 997)}...` : fullText;

    if (attachment.kind === 'image') {
      const photoRes = await sendTelegramMultipartMedia(
        'sendPhoto',
        'photo',
        attachment,
        caption,
        target
      );
      if (photoRes.ok) {
        return { ok: true, deliveryType: 'photo' };
      }
      const docFallback = await sendTelegramMultipartMedia(
        'sendDocument',
        'document',
        attachment,
        caption,
        target
      );
      if (docFallback.ok) {
        return { ok: true, deliveryType: 'pdf' };
      }
    } else {
      const docRes = await sendTelegramMultipartMedia(
        'sendDocument',
        'document',
        attachment,
        caption,
        target
      );
      if (docRes.ok) {
        return { ok: true, deliveryType: 'pdf' };
      }
    }
  }

  const fallbackResult = await sendTelegramTextMessage(fullText, target);
  return {
    ok: fallbackResult.ok,
    deliveryType: 'text',
    error: fallbackResult.error,
  };
}

async function sendNoticeWithAttachmentSupport(
  collegeName: string,
  notice: ScrapedNotice,
  targets: TelegramTarget[],
  selectorConfig: SelectorConfig = {}
): Promise<{
  ok: boolean;
  deliveryType: 'pdf' | 'photo' | 'text';
  deadlineIso: string | null;
  attachment: DownloadedAttachment | null;
  fullText: string;
  sentChatIds: string[];
  error?: string;
}> {
  const { attachment, extractedText } = await resolveNoticeAttachmentAndText(
    notice.link,
    notice.title,
    selectorConfig
  );
  const deadlineIso = extractDeadlineIsoFromText(`${notice.title} ${extractedText}`);
  const fullText = formatTelegramMessage(collegeName, notice, deadlineIso);

  let anyOk = false;
  let lastDeliveryType: 'pdf' | 'photo' | 'text' = 'text';
  const errors: string[] = [];
  const sentChatIds: string[] = [];

  if (targets.length === 0) {
    errors.push('Telegram Bot Token বা Chat ID কনফিগার করা নেই');
  }

  for (const target of targets) {
    const res = await deliverPreparedNoticeToTarget(fullText, attachment, target);
    if (res.ok) {
      anyOk = true;
      lastDeliveryType = res.deliveryType;
      sentChatIds.push(target.chatId.replace(/^\./, ''));
    } else if (res.error) {
      errors.push(`${target.chatId}${target.threadId ? `#${target.threadId}` : ''}: ${res.error}`);
    }
  }

  return {
    ok: anyOk,
    deliveryType: lastDeliveryType,
    deadlineIso,
    attachment,
    fullText,
    sentChatIds,
    error: errors.length > 0 ? errors.join(' | ') : undefined,
  };
}

async function updateCollegeHealth(
  college: CollegeRow,
  outcome: { ok: true } | { ok: false; errorMessage: string },
  globalConfig: TelegramRuntimeConfig
): Promise<void> {
  const nowIso = new Date().toISOString();

  if (outcome.ok) {
    await supabase
      .from('colleges')
      .update({
        last_checked_at: nowIso,
        last_status: 'ok',
        last_error: null,
        consecutive_failures: 0,
      })
      .eq('id', college.id);
    return;
  }

  const nextFailures = (college.consecutive_failures ?? 0) + 1;
  await supabase
    .from('colleges')
    .update({
      last_checked_at: nowIso,
      last_status: 'error',
      last_error: outcome.errorMessage.slice(0, 500),
      consecutive_failures: nextFailures,
    })
    .eq('id', college.id);

  // টানা ৩ বার (এবং এরপর প্রতি ৬ বার পর পর) ব্যর্থ হলে এডমিনের টেলিগ্রামে সতর্কবার্তা পাঠানো হবে
  if (nextFailures === 3 || (nextFailures > 3 && nextFailures % 6 === 0)) {
    const alertText =
      `⚠️ হেলথ অ্যালার্ট — ${college.name}\n\n` +
      `এই কলেজের নোটিশ বোর্ড টানা ${nextFailures} বার স্ক্যান করতে ব্যর্থ হয়েছে।\n` +
      `কারণ: ${outcome.errorMessage}\n` +
      `লিংক: ${college.notice_url}`;

    const adminTargets = parseTelegramTargets(
      globalConfig.chatId,
      globalConfig.telegramThreadId
    );
    let anySent = false;
    let lastErr = '';
    for (const t of adminTargets) {
      const alertRes = await sendTelegramTextMessage(alertText, {
        botToken: globalConfig.botToken,
        chatId: t.chatId,
        ...(t.threadId ? { threadId: t.threadId } : {}),
      });
      if (alertRes.ok) {
        anySent = true;
      } else if (alertRes.error) {
        lastErr = alertRes.error;
      }
    }
    if (anySent) {
      console.log(`[Health Alert] Sent failure alert for ${college.name} (failures=${nextFailures})`);
    } else if (adminTargets.length > 0) {
      console.error(`[Health Alert] Failed to send alert for ${college.name}: ${lastErr}`);
    }
  }
}

async function upsertNoticeRowsSafe(
  rows: NoticeInsertRow[],
  ignoreDuplicates: boolean
): Promise<{ insertedIds: string[]; errorMessage?: string }> {
  const tryUpsert = async (payload: NoticeInsertRow[]) =>
    supabase
      .from('notices')
      .upsert(payload, { onConflict: 'link', ignoreDuplicates })
      .select('id');

  const isPublishedAtMissing = (msg: string) => msg.toLowerCase().includes('published_at');
  const isUniqueHashConflict = (msg: string, code?: string) =>
    code === '23505' ||
    msg.toLowerCase().includes('content_hash') ||
    msg.toLowerCase().includes('duplicate key');

  const attemptSafe = async (payload: NoticeInsertRow[]) => {
    const res = await tryUpsert(payload);
    if (!res.error) return res;
    if (isPublishedAtMissing(res.error.message)) {
      console.warn('[DB] published_at column missing in schema; retrying without published_at.');
      const stripped = payload.map(({ published_at: _omit, ...rest }) => rest);
      return tryUpsert(stripped);
    }
    return res;
  };

  const firstAttempt = await attemptSafe(rows);
  if (!firstAttempt.error) {
    return { insertedIds: (firstAttempt.data || []).map((r) => String(r.id)) };
  }

  // একই ব্যাচে কোনো একটি নোটিশ unique(college_id, content_hash)-এ আটকে গেলে
  // পুরো ব্যাচ যেন ব্যর্থ না হয়, তাই এক-এক করে নিরাপদে ইনসার্ট করা হবে
  if (isUniqueHashConflict(firstAttempt.error.message, firstAttempt.error.code)) {
    console.warn(
      `[DB] Batch upsert hit unique conflict (${firstAttempt.error.message}); retrying row-by-row...`
    );
    const insertedIds: string[] = [];
    for (const row of rows) {
      const singleRes = await attemptSafe([row]);
      if (!singleRes.error && singleRes.data) {
        for (const r of singleRes.data) {
          insertedIds.push(String(r.id));
        }
      } else if (singleRes.error) {
        if (isUniqueHashConflict(singleRes.error.message, singleRes.error.code)) {
          console.log(`[DB] Skipping duplicate content_hash notice: ${row.title}`);
          continue;
        }
        return { insertedIds, errorMessage: singleRes.error.message };
      }
    }
    return { insertedIds };
  }

  return { insertedIds: [], errorMessage: firstAttempt.error.message };
}

async function processCollege(
  college: CollegeRow,
  globalConfig: TelegramRuntimeConfig
): Promise<{
  newCount: number;
  sentCount: number;
  pendingCount?: number;
  warningError?: string;
  telegramError?: string;
}> {
  console.log(`\n[College] Scraping ${college.name} (${college.notice_url})...`);

  const { notices: scrapedNotices } = await scrapeCollegeNotices(
    college.notice_url,
    college.selector_config
  );
  console.log(`[College] Scraped ${scrapedNotices.length} recent notices (max 20) for ${college.name}`);

  if (scrapedNotices.length === 0) {
    const noMatchMsg = 'নোটিশ বোর্ডে কোনো নোটিশ খুঁজে পাওয়া যায়নি (স্ট্রাকচার পরিবর্তিত হতে পারে)।';
    console.warn(`[College] No notices matched selector for ${college.name}`);
    await updateCollegeHealth(college, { ok: false, errorMessage: noMatchMsg }, globalConfig);
    return { newCount: 0, sentCount: 0, warningError: noMatchMsg };
  }

  // স্ক্র্যাপিং সফল হয়েছে -> হেলথ স্ট্যাটাস স্বাভাবিক করা হচ্ছে
  await updateCollegeHealth(college, { ok: true }, globalConfig);

  // Check if this college has any existing rows in notices table (Baseline check)
  const { count: existingCount, error: countError } = await supabase
    .from('notices')
    .select('id', { count: 'exact', head: true })
    .eq('college_id', college.id);

  if (countError) {
    throw new Error(`Failed to count existing notices for ${college.name}: ${countError.message}`);
  }

  const totalExisting = existingCount ?? 0;
  console.log(`[DB] Found ${totalExisting} existing notices for ${college.name}`);

  const nowIso = new Date().toISOString();

  // BASELINE RUN: No existing notices for this college -> save top 20 with notified=true, NO Telegram
  if (totalExisting === 0) {
    const baselineRows: NoticeInsertRow[] = scrapedNotices.map((item, idx) => ({
      college_id: college.id,
      title: item.title,
      link: item.link,
      date: item.date || null,
      published_at: parseNoticePublishedAt(item.date, idx),
      content_hash: generateNoticeHash(item.title, item.link),
      notified: true,
      notified_at: nowIso,
    }));

    const baselineRes = await upsertNoticeRowsSafe(baselineRows, true);
    if (baselineRes.errorMessage) {
      throw new Error(`Baseline insert failed for ${college.name}: ${baselineRes.errorMessage}`);
    }

    console.log(
      `[Baseline] Baseline scan complete for ${college.name}: ${baselineRows.length} notices saved (Telegram skipped)`
    );
    return { newCount: 0, sentCount: 0 };
  }

  // SUBSEQUENT RUNS: Duplicate-check primarily by notice link
  const scrapedLinks = scrapedNotices.map((n) => n.link);
  const { data: existingLinkRows, error: linkCheckError } = await supabase
    .from('notices')
    .select('link')
    .in('link', scrapedLinks);

  if (linkCheckError) {
    throw new Error(`Duplicate link check failed for ${college.name}: ${linkCheckError.message}`);
  }

  const existingLinks = new Set((existingLinkRows || []).map((row) => row.link as string));
  const candidateNotices = scrapedNotices.filter((item) => !existingLinks.has(item.link));

  console.log(`[Diff] ${candidateNotices.length} new notices detected for ${college.name}`);

  let genuinelyNewCount = 0;
  if (candidateNotices.length > 0) {
    const newRows: NoticeInsertRow[] = candidateNotices.map((item, idx) => ({
      college_id: college.id,
      title: item.title,
      link: item.link,
      date: item.date || null,
      published_at: parseNoticePublishedAt(item.date, idx),
      content_hash: generateNoticeHash(item.title, item.link),
      notified: false,
      notified_at: null,
    }));

    const insertRes = await upsertNoticeRowsSafe(newRows, true);
    if (insertRes.errorMessage) {
      throw new Error(`Upsert failed for ${college.name}: ${insertRes.errorMessage}`);
    }

    genuinelyNewCount = insertRes.insertedIds.length;
    console.log(`[DB] Inserted ${genuinelyNewCount} genuinely new notices for ${college.name}`);
  }

  // RETRY + DISPATCH: notified = false থাকা সব নোটিশ (নতুন + আগের ব্যর্থ) পুরনো-থেকে-নতুন ক্রমে পাঠানো হবে
  const { data: pendingNotices, error: pendingError } = await supabase
    .from('notices')
    .select('id, title, link, date')
    .eq('college_id', college.id)
    .eq('notified', false)
    .order('created_at', { ascending: true })
    .limit(15);

  if (pendingError) {
    throw new Error(`Failed to fetch pending notifications for ${college.name}: ${pendingError.message}`);
  }

  const dispatchQueue = pendingNotices || [];
  if (dispatchQueue.length === 0) {
    return { newCount: genuinelyNewCount, sentCount: 0, pendingCount: 0 };
  }

  console.log(`[Dispatch] ${dispatchQueue.length} pending notices in Telegram queue for ${college.name}`);
  const targets = resolveCollegeTelegramTargets(college, globalConfig);

  if (!globalConfig.botToken || targets.length === 0) {
    const missingCfgErr = !globalConfig.botToken
      ? 'Telegram Bot Token কনফিগার করা নেই (settings টেবিল বা GitHub Secret যাচাই করুন)'
      : 'Telegram Chat ID কনফিগার করা নেই (কলেজ বা ডিফল্ট সেটিংস যাচাই করুন)';
    console.error(`[Telegram] Skipping ${dispatchQueue.length} notice(s) for ${college.name}: ${missingCfgErr}`);
    return {
      newCount: genuinelyNewCount,
      sentCount: 0,
      pendingCount: dispatchQueue.length,
      telegramError: missingCfgErr,
    };
  }

  let sentCount = 0;
  let lastTelegramError: string | undefined;
  let deadlinesChanged = false;
  for (const row of dispatchQueue) {
    const sendRes = await sendNoticeWithAttachmentSupport(
      college.name,
      {
        title: row.title,
        link: row.link,
        date: row.date || undefined,
      },
      targets,
      college.selector_config
    );

    if (sendRes.ok) {
      await supabase
        .from('notices')
        .update({ notified: true, notified_at: new Date().toISOString() })
        .eq('id', row.id);
      sentCount += 1;
      console.log(`[Telegram] Sent (${sendRes.deliveryType.toUpperCase()}) to ${sendRes.sentChatIds.length} chat(s): ${row.title}`);

      // যদি শেষ তারিখ (Deadline) পাওয়া যায়, তবে রিমাইন্ডার লিস্টে যুক্ত করা হবে
      if (sendRes.deadlineIso) {
        const alreadyTracked = globalConfig.upcomingDeadlines.some(
          (d) => d.notice_link === row.link
        );
        if (!alreadyTracked) {
          globalConfig.upcomingDeadlines.push({
            notice_link: row.link,
            college_id: college.id,
            college_name: college.name,
            title: row.title,
            link: row.link,
            deadline_date: sendRes.deadlineIso,
            reminded_days: [],
            chat_id: college.telegram_chat_id || null,
            thread_id: college.telegram_thread_id || null,
          });
          deadlinesChanged = true;
        }
      }

      // পার্সোনাল সাবস্ক্রিপশন (/subscribe) ম্যাচিং শিক্ষার্থীদের ইনবক্সে পাঠানো হবে
      if (globalConfig.subscriptions.length > 0 && globalConfig.botToken) {
        const sentSet = new Set(sendRes.sentChatIds);
        const collegeLower = college.name.toLowerCase();
        const titleLower = row.title.toLowerCase();

        for (const sub of globalConfig.subscriptions) {
          const cleanSubChat = String(sub.chat_id || '').trim();
          if (!cleanSubChat || sentSet.has(cleanSubChat)) continue;
          const kws = Array.isArray(sub.keywords) ? sub.keywords : [];
          const matchedKw = kws.find((kw) => {
            const q = String(kw || '').trim().toLowerCase();
            if (!q) return false;
            return q === 'সব' || q === 'all' || collegeLower.includes(q) || titleLower.includes(q);
          });
          if (!matchedKw) continue;

          const subText = `⭐ সাবস্ক্রিপশন অ্যালার্ট ("${matchedKw}")\n\n${sendRes.fullText}`;
          const subRes = await deliverPreparedNoticeToTarget(subText, sendRes.attachment, {
            botToken: globalConfig.botToken,
            chatId: cleanSubChat,
          });
          if (subRes.ok) {
            sentSet.add(cleanSubChat);
          }
        }
      }
      if (sendRes.error) {
        lastTelegramError = sendRes.error;
        console.warn(`[Telegram] Partial target failure for "${row.title}": ${sendRes.error}`);
      }
    } else {
      lastTelegramError = sendRes.error || 'অজানা টেলিগ্রাম ত্রুটি';
      console.error(`[Telegram] Failed to send "${row.title}" (will retry next run): ${lastTelegramError}`);
    }
  }

  if (deadlinesChanged) {
    await supabase.from('settings').upsert(
      {
        key: 'upcoming_deadlines',
        value: JSON.stringify(globalConfig.upcomingDeadlines.slice(-100)),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
  }

  const remainingPending = Math.max(0, dispatchQueue.length - sentCount);
  console.log(`[Telegram] Sent ${sentCount}/${dispatchQueue.length} telegram messages for ${college.name}`);
  return {
    newCount: genuinelyNewCount,
    sentCount,
    pendingCount: remainingPending,
    ...(lastTelegramError ? { telegramError: lastTelegramError } : {}),
  };
}

function getDhakaDateAndHour(date = new Date()): { dhakaDate: string; dhakaHour: number } {
  const dhakaDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(date);
  const hourStr = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  const parsed = Number(hourStr);
  return { dhakaDate, dhakaHour: Number.isFinite(parsed) ? parsed % 24 : 0 };
}

async function saveDigestDiagnostics(
  status: 'sent' | 'error' | 'skipped',
  detail: string,
  sentDate?: string
): Promise<void> {
  const nowIso = new Date().toISOString();
  const rows = [
    { key: 'last_daily_digest_at', value: nowIso, updated_at: nowIso },
    { key: 'last_daily_digest_status', value: status, updated_at: nowIso },
    { key: 'last_daily_digest_error', value: status === 'error' ? detail.slice(0, 500) : '', updated_at: nowIso },
  ];
  if (sentDate) {
    rows.push({ key: 'last_daily_digest_date', value: sentDate, updated_at: nowIso });
  }
  await supabase.from('settings').upsert(rows, { onConflict: 'key' });
}

async function maybeSendDailyDigest(globalConfig: TelegramRuntimeConfig): Promise<void> {
  const { dhakaDate, dhakaHour } = getDhakaDateAndHour();

  // রাত ৯টা থেকে ১১:৫৯ (21:00–23:59 BST)-এর মধ্যে দিনে একবারই ডাইজেস্ট পাঠানো হবে
  if (dhakaHour < 21 || dhakaHour > 23 || globalConfig.lastDailyDigestDate === dhakaDate) {
    return;
  }

  // Cloudflare Worker cron-এর সাথে ডুপ্লিকেট পাঠানো এড়াতে সর্বশেষ ডাইজেস্ট তারিখ ও সময় পুনরায় যাচাই
  try {
    const { data: freshRows } = await supabase
      .from('settings')
      .select('key, value')
      .in('key', ['last_daily_digest_date', 'last_daily_digest_attempt_at']);

    let freshDate = '';
    let freshAttemptAt = '';
    for (const r of freshRows || []) {
      if (r.key === 'last_daily_digest_date' && typeof r.value === 'string') {
        freshDate = r.value.trim();
      }
      if (r.key === 'last_daily_digest_attempt_at' && typeof r.value === 'string') {
        freshAttemptAt = r.value.trim();
      }
    }
    if (freshDate === dhakaDate) {
      return;
    }
    if (freshAttemptAt) {
      const attemptMs = Date.parse(freshAttemptAt);
      if (!Number.isNaN(attemptMs) && Date.now() - attemptMs < 5 * 60 * 1000) {
        console.log('[Daily Digest] Another runner is already sending today digest. Skipping.');
        return;
      }
    }
    await supabase.from('settings').upsert(
      { key: 'last_daily_digest_attempt_at', value: new Date().toISOString(), updated_at: new Date().toISOString() },
      { onConflict: 'key' }
    );
  } catch {
    // ignore lock read error and proceed safely
  }

  if (!globalConfig.botToken || !globalConfig.chatId) {
    const msg = 'Telegram Bot Token বা Chat ID কনফিগার না থাকায় ডেইলি ডাইজেস্ট পাঠানো যায়নি।';
    console.warn(`[Daily Digest] Skipped: ${msg}`);
    await saveDigestDiagnostics('error', msg);
    return;
  }

  console.log(`[Daily Digest] Preparing digest for ${dhakaDate}...`);
  const startOfDhakaDayUtc = new Date(`${dhakaDate}T00:00:00+06:00`).toISOString();

  const [{ data: colleges }, { data: todayNotices }] = await Promise.all([
    supabase
      .from('colleges')
      .select('id, name, is_active, last_status, consecutive_failures'),
    supabase
      .from('notices')
      .select('id, college_id, title, colleges(name)')
      .gte('created_at', startOfDhakaDayUtc),
  ]);

  const activeColleges = (colleges || []).filter((c) => c.is_active);
  const errorColleges = activeColleges.filter((c) => c.last_status === 'error');
  const noticesList = (todayNotices || []) as Array<{
    id: string;
    college_id: string;
    title: string;
    colleges?: { name?: string } | Array<{ name?: string }> | null;
  }>;

  const countsByCollege = new Map<string, { name: string; count: number }>();
  for (const item of noticesList) {
    const colRel = Array.isArray(item.colleges) ? item.colleges[0] : item.colleges;
    const name = colRel?.name || 'অজানা কলেজ';
    const curr = countsByCollege.get(item.college_id) || { name, count: 0 };
    curr.count += 1;
    countsByCollege.set(item.college_id, curr);
  }

  const lines: string[] = [
    `📊 দৈনিক নোটিশ ডাইজেস্ট (${dhakaDate})`,
    '',
    `🏫 সক্রিয় কলেজ: ${activeColleges.length} টি`,
    `📰 আজকের মোট নতুন নোটিশ: ${noticesList.length} টি`,
  ];

  if (countsByCollege.size > 0) {
    lines.push('', '📌 কলেজভিত্তিক সারসংক্ষেপ:');
    for (const entry of countsByCollege.values()) {
      lines.push(`• ${entry.name}: ${entry.count} টি`);
    }
  } else {
    lines.push('', 'ℹ️ আজ এখনো কোনো নতুন নোটিশ পাওয়া যায়নি।');
  }

  if (errorColleges.length > 0) {
    lines.push('', `⚠️ স্ক্যান সমস্যাযুক্ত কলেজ (${errorColleges.length} টি):`);
    for (const errCol of errorColleges) {
      lines.push(`• ${errCol.name} (টানা ${errCol.consecutive_failures || 1} বার ব্যর্থ)`);
    }
  }

  const digestTargets = parseTelegramTargets(
    globalConfig.chatId,
    globalConfig.telegramThreadId
  );
  let digestSentAny = false;
  let lastDigestErr = '';
  for (const t of digestTargets) {
    const sendRes = await sendTelegramTextMessage(lines.join('\n'), {
      botToken: globalConfig.botToken,
      chatId: t.chatId,
      ...(t.threadId ? { threadId: t.threadId } : {}),
    });
    if (sendRes.ok) {
      digestSentAny = true;
    } else if (sendRes.error) {
      lastDigestErr = sendRes.error;
    }
  }

  if (digestSentAny) {
    await saveDigestDiagnostics('sent', `Sent to ${digestTargets.length} target(s)`, dhakaDate);
    console.log(`[Daily Digest] Sent successfully for ${dhakaDate} (${digestTargets.length} chat(s))`);
  } else {
    const errText = lastDigestErr || 'No valid Chat ID';
    await saveDigestDiagnostics('error', errText);
    console.error(`[Daily Digest] Failed to send: ${errText}`);
  }
}

async function maybeSendDeadlineReminders(globalConfig: TelegramRuntimeConfig): Promise<void> {
  if (!globalConfig.botToken || globalConfig.upcomingDeadlines.length === 0) {
    return;
  }

  const { dhakaDate } = getDhakaDateAndHour();
  const todayMs = Date.parse(`${dhakaDate}T00:00:00+06:00`);
  if (Number.isNaN(todayMs)) return;

  const updatedEntries: UpcomingDeadlineEntry[] = [];
  let dirty = false;

  for (const entry of globalConfig.upcomingDeadlines) {
    const deadlineMs = Date.parse(`${entry.deadline_date}T00:00:00+06:00`);
    if (Number.isNaN(deadlineMs)) {
      dirty = true;
      continue;
    }

    const daysLeft = Math.round((deadlineMs - todayMs) / (24 * 60 * 60 * 1000));
    // মেয়াদোত্তীর্ণ হওয়ার ১ দিনের বেশি পুরোনো হলে তালিকা থেকে সরিয়ে দেওয়া হবে
    if (daysLeft < -1) {
      dirty = true;
      continue;
    }

    const remindedDays = Array.isArray(entry.reminded_days) ? [...entry.reminded_days] : [];

    if ((daysLeft === 2 || daysLeft === 1 || daysLeft === 0) && !remindedDays.includes(daysLeft)) {
      const dayLabel =
        daysLeft === 0
          ? 'আজই শেষ দিন!'
          : daysLeft === 1
          ? 'আগামীকাল শেষ দিন (১ দিন বাকি)'
          : 'আর মাত্র ২ দিন বাকি';

      const reminderText =
        `⏰ ডেডলাইন রিমাইন্ডার (${dayLabel}) — ${entry.college_name}\n\n` +
        `⏳ শেষ তারিখ: ${entry.deadline_date}\n` +
        `📌 ${entry.title}\n` +
        `🔗 ${entry.link}`;

      const entryThreadId =
        typeof entry.thread_id === 'number' && entry.thread_id > 0 ? entry.thread_id : undefined;
      const customTargets = parseTelegramTargets(entry.chat_id, entryThreadId);
      const targets =
        customTargets.length > 0
          ? customTargets
          : parseTelegramTargets(
              globalConfig.chatId,
              entryThreadId ?? globalConfig.telegramThreadId ?? undefined
            );
      const sentSet = new Set<string>();
      let sentOk = false;

      for (const t of targets) {
        const res = await sendTelegramTextMessage(reminderText, {
          botToken: globalConfig.botToken,
          chatId: t.chatId,
          ...(t.threadId ? { threadId: t.threadId } : {}),
        });
        if (res.ok) {
          sentOk = true;
          sentSet.add(t.chatId);
        }
      }

      // ব্যক্তিগত সাবস্ক্রাইবারদেরও ডেডলাইন রিমাইন্ডার পাঠানো হবে
      if (globalConfig.subscriptions.length > 0) {
        const collegeLower = entry.college_name.toLowerCase();
        const titleLower = entry.title.toLowerCase();
        for (const sub of globalConfig.subscriptions) {
          const cleanSubChat = String(sub.chat_id || '').trim();
          if (!cleanSubChat || sentSet.has(cleanSubChat)) continue;
          const kws = Array.isArray(sub.keywords) ? sub.keywords : [];
          const matched = kws.some((kw) => {
            const q = String(kw || '').trim().toLowerCase();
            return q && (q === 'সব' || q === 'all' || collegeLower.includes(q) || titleLower.includes(q));
          });
          if (!matched) continue;
          const subRes = await sendTelegramTextMessage(reminderText, {
            botToken: globalConfig.botToken,
            chatId: cleanSubChat,
          });
          if (subRes.ok) {
            sentOk = true;
            sentSet.add(cleanSubChat);
          }
        }
      }

      if (sentOk) {
        remindedDays.push(daysLeft);
        dirty = true;
        console.log(
          `[Deadline Reminder] Sent (${daysLeft}d left) for "${entry.title}" (${entry.deadline_date})`
        );
      }
    }

    updatedEntries.push({
      ...entry,
      reminded_days: remindedDays,
    });
  }

  if (dirty) {
    await supabase.from('settings').upsert(
      {
        key: 'upcoming_deadlines',
        value: JSON.stringify(updatedEntries.slice(-100)),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
  }
}

async function maybeCleanupOldScanLogs(globalConfig: TelegramRuntimeConfig): Promise<void> {
  const { dhakaDate } = getDhakaDateAndHour();
  if (globalConfig.lastLogCleanupDate === dhakaDate) {
    return;
  }

  const retentionDays = 60;
  const cutoffIso = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();

  try {
    const { error } = await supabase
      .from('test_runs')
      .delete()
      .lt('created_at', cutoffIso);

    if (error) {
      console.warn(`[Log Cleanup] Failed to clean old test_runs: ${error.message}`);
      return;
    }

    await supabase.from('settings').upsert(
      {
        key: 'last_log_cleanup_date',
        value: dhakaDate,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
    console.log(`[Log Cleanup] Cleaned scan logs older than ${retentionDays} days (< ${cutoffIso})`);
  } catch (err: unknown) {
    console.warn(
      `[Log Cleanup] Exception: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function runTestMode(): Promise<void> {
  if (!TEST_COLLEGE_ID || !TEST_RUN_ID) {
    console.error('[Test Mode] Missing TEST_COLLEGE_ID or TEST_RUN_ID');
    process.exit(1);
  }

  console.log(`[Test Mode] Running test scrape for college_id=${TEST_COLLEGE_ID}, test_run_id=${TEST_RUN_ID}`);

  await supabase
    .from('test_runs')
    .update({ status: 'running', updated_at: new Date().toISOString() })
    .eq('id', TEST_RUN_ID);

  try {
    const { data: college, error: collegeError } = await supabase
      .from('colleges')
      .select('id, name, notice_url, selector_config, is_active')
      .eq('id', TEST_COLLEGE_ID)
      .single();

    if (collegeError || !college) {
      throw new Error(collegeError?.message || `College not found: ${TEST_COLLEGE_ID}`);
    }

    const targetCollege = college as CollegeRow;
    const { notices: scrapedNotices, totalMatched } = await scrapeCollegeNotices(
      targetCollege.notice_url,
      targetCollege.selector_config
    );

    const sample = scrapedNotices.slice(0, 5).map((item) => ({
      title: item.title,
      date: item.date || null,
      link: item.link,
    }));

    const { error: updateError } = await supabase
      .from('test_runs')
      .update({
        status: 'success',
        updated_at: new Date().toISOString(),
        result: {
          mode: 'test',
          college_name: targetCollege.name,
          notice_url: targetCollege.notice_url,
          parsed_count: totalMatched,
          sample,
        },
      })
      .eq('id', TEST_RUN_ID);

    if (updateError) {
      throw new Error(`Failed to save test_runs result: ${updateError.message}`);
    }

    console.log(
      `[Test Mode] Success for ${targetCollege.name}: matched=${totalMatched}, sample=${sample.length} (no DB notices written, no Telegram sent)`
    );
  } catch (err: unknown) {
    const errName = err instanceof Error ? err.name : 'UnknownError';
    const errMsg = formatReadableFetchError(err);
    const errStatus = err instanceof HttpStatusError ? err.status : undefined;

    console.error('[Test Mode Error]', { name: errName, message: errMsg, status: errStatus });

    await supabase
      .from('test_runs')
      .update({
        status: 'error',
        updated_at: new Date().toISOString(),
        result: {
          mode: 'test',
          error: {
            name: errName,
            message: errMsg,
            ...(errStatus !== undefined ? { status: errStatus } : {}),
          },
        },
      })
      .eq('id', TEST_RUN_ID);

    process.exit(1);
  }
}

async function runBaselineMode(): Promise<void> {
  if (!TEST_COLLEGE_ID || !TEST_RUN_ID) {
    console.error('[Baseline Mode] Missing TEST_COLLEGE_ID or TEST_RUN_ID');
    process.exit(1);
  }

  console.log(`[Baseline Mode] Running initial 20-notice baseline for college_id=${TEST_COLLEGE_ID}`);

  await supabase
    .from('test_runs')
    .update({ status: 'running', updated_at: new Date().toISOString() })
    .eq('id', TEST_RUN_ID);

  const globalConfig = await loadTelegramConfig();

  try {
    const { data: college, error: collegeError } = await supabase
      .from('colleges')
      .select('id, name, notice_url, selector_config, is_active, consecutive_failures')
      .eq('id', TEST_COLLEGE_ID)
      .single();

    if (collegeError || !college) {
      throw new Error(collegeError?.message || `College not found: ${TEST_COLLEGE_ID}`);
    }

    const targetCollege = college as CollegeRow;
    const { notices: scrapedNotices, totalMatched } = await scrapeCollegeNotices(
      targetCollege.notice_url,
      targetCollege.selector_config
    );

    if (scrapedNotices.length === 0) {
      const noMatchMsg = 'নোটিশ বোর্ডে কোনো নোটিশ খুঁজে পাওয়া যায়নি (স্ট্রাকচার যাচাই করুন)।';
      await updateCollegeHealth(targetCollege, { ok: false, errorMessage: noMatchMsg }, globalConfig);
      throw new Error(noMatchMsg);
    }

    await updateCollegeHealth(targetCollege, { ok: true }, globalConfig);

    const nowIso = new Date().toISOString();
    const baselineRows: NoticeInsertRow[] = scrapedNotices.map((item, idx) => ({
      college_id: targetCollege.id,
      title: item.title,
      link: item.link,
      date: item.date || null,
      published_at: parseNoticePublishedAt(item.date, idx),
      content_hash: generateNoticeHash(item.title, item.link),
      notified: true,
      notified_at: nowIso,
    }));

    // নতুনের পাশাপাশি পুরোনো বেসলাইন নোটিশের তারিখ ও published_at আপডেট রাখা হচ্ছে
    const upsertRes = await upsertNoticeRowsSafe(baselineRows, false);
    if (upsertRes.errorMessage) {
      throw new Error(`Baseline upsert failed: ${upsertRes.errorMessage}`);
    }

    // প্রিভিউ মোডালের জন্য সাম্প্রতিক ১০টি নোটিশের PDF/ছবি ডিটেইল ক্যাশ করা হচ্ছে (SPA/404 সাইটসহ)
    const cacheEntries: Record<string, CachedNoticeAttachmentRecord> = {};
    for (const item of scrapedNotices.slice(0, 10)) {
      const normalized = normalizeAttachmentUrl(item.link);
      if (looksLikePdfUrl(normalized) || looksLikeImageUrl(normalized)) {
        cacheEntries[item.link] = {
          attachments: [{ kind: looksLikeImageUrl(normalized) ? 'image' : 'pdf', url: normalized }],
          textExcerpt: null,
          pageTitle: item.title,
        };
        continue;
      }
      const detail = await fetchDetailHtmlAndText(item.link, targetCollege.selector_config).catch(
        () => null
      );
      if (detail) {
        const rec = buildCacheRecordFromCandidates(detail.candidates, detail.extractedText, item.title);
        if (rec) {
          cacheEntries[item.link] = rec;
        }
      }
    }
    await saveNoticeAttachmentCacheEntries(cacheEntries);

    const sample = scrapedNotices.slice(0, 5).map((item) => ({
      title: item.title,
      date: item.date || null,
      link: item.link,
    }));

    await supabase
      .from('test_runs')
      .update({
        status: 'success',
        updated_at: new Date().toISOString(),
        result: {
          mode: 'baseline',
          college_name: targetCollege.name,
          notice_url: targetCollege.notice_url,
          parsed_count: totalMatched,
          saved_count: baselineRows.length,
          sample,
        },
      })
      .eq('id', TEST_RUN_ID);

    console.log(
      `[Baseline Mode] Completed for ${targetCollege.name}: saved=${baselineRows.length} notices (Telegram skipped)`
    );
  } catch (err: unknown) {
    const errName = err instanceof Error ? err.name : 'BaselineError';
    const errMsg = formatReadableFetchError(err);
    const errStatus = err instanceof HttpStatusError ? err.status : undefined;

    await supabase
      .from('test_runs')
      .update({
        status: 'error',
        updated_at: new Date().toISOString(),
        result: {
          mode: 'baseline',
          error: {
            name: errName,
            message: errMsg,
            ...(errStatus !== undefined ? { status: errStatus } : {}),
          },
        },
      })
      .eq('id', TEST_RUN_ID);

    process.exit(1);
  }
}

async function saveAutoScanSettingsStatus(
  status: string,
  message: string
): Promise<void> {
  const nowIso = new Date().toISOString();
  await supabase.from('settings').upsert(
    [
      { key: 'last_auto_scan_at', value: nowIso, updated_at: nowIso },
      { key: 'last_auto_scan_status', value: status, updated_at: nowIso },
      { key: 'last_auto_scan_message', value: message, updated_at: nowIso },
    ],
    { onConflict: 'key' }
  );
}

interface CollegeScanLogEntry {
  college_id: string;
  college_name: string;
  notice_url: string;
  status: 'ok' | 'error';
  new_notices: number;
  sent_count: number;
  pending_notices?: number;
  error_message?: string | null;
  telegram_error?: string | null;
}

let activeNormalRunId = TEST_RUN_ID;
let activeNormalTrigger = 'github_schedule';

async function main() {
  const startedAtMs = Date.now();
  console.log(`[Scraper] Notice check started at ${new Date().toISOString()} (mode=${SCRAPE_MODE})`);

  if (SCRAPE_MODE === 'test') {
    await runTestMode();
    return;
  }

  if (SCRAPE_MODE === 'baseline') {
    await runBaselineMode();
    return;
  }

  const globalConfig = await loadTelegramConfig();
  console.log(
    `[Settings] Telegram config loaded (botToken=${globalConfig.botToken ? 'configured' : 'missing'}, chatId=${globalConfig.chatId ? 'configured' : 'missing'}, autoScanEnabled=${globalConfig.autoScanEnabled})`
  );

  // অ্যাডমিন ড্যাশবোর্ড থেকে অটো-স্ক্যান বন্ধ করা থাকলে শিডিউলড রান স্কিপ হবে
  if (!TEST_RUN_ID && !globalConfig.autoScanEnabled) {
    console.log('[AutoScan] Auto-scan is disabled in Admin Settings. Skipping scheduled run.');
    return;
  }

  // প্রতিটি normal স্ক্যানের জন্য (GitHub Schedule সহ) test_runs টেবিলে লগ সংরক্ষণ করা হবে
  if (activeNormalRunId) {
    const { data: existingRun } = await supabase
      .from('test_runs')
      .select('result')
      .eq('id', activeNormalRunId)
      .maybeSingle();

    const existingTrigger = (existingRun?.result as { trigger?: string } | null)?.trigger;
    if (existingTrigger) {
      activeNormalTrigger = existingTrigger;
    } else {
      activeNormalTrigger = 'manual';
    }

    await supabase
      .from('test_runs')
      .update({ status: 'running', updated_at: new Date().toISOString() })
      .eq('id', activeNormalRunId);
  } else {
    activeNormalTrigger = 'github_schedule';
    const { data: insertedRun } = await supabase
      .from('test_runs')
      .insert({
        college_id: null,
        status: 'running',
        result: { mode: 'normal', trigger: activeNormalTrigger },
      })
      .select('id')
      .single();

    if (insertedRun?.id) {
      activeNormalRunId = insertedRun.id;
    }
  }

  const { data: colleges, error: collegesError } = await supabase
    .from('colleges')
    .select('id, name, notice_url, selector_config, is_active, telegram_chat_id, telegram_thread_id, consecutive_failures')
    .eq('is_active', true);

  if (collegesError) {
    console.error('[Scraper] Failed to load active colleges:', collegesError.message);
    await saveAutoScanSettingsStatus('error', collegesError.message);
    if (activeNormalRunId) {
      await supabase
        .from('test_runs')
        .update({
          status: 'error',
          updated_at: new Date().toISOString(),
          result: {
            mode: 'normal',
            trigger: activeNormalTrigger,
            duration_ms: Date.now() - startedAtMs,
            error: { name: 'DatabaseError', message: collegesError.message },
          },
        })
        .eq('id', activeNormalRunId);
    }
    process.exit(1);
  }

  const activeColleges = (colleges || []) as CollegeRow[];
  console.log(`[Scraper] Found ${activeColleges.length} active colleges`);

  let totalNew = 0;
  let totalSent = 0;
  let totalPending = 0;
  let failedColleges = 0;
  let telegramFailedColleges = 0;
  const collegeResults: CollegeScanLogEntry[] = [];

  for (const college of activeColleges) {
    try {
      const { newCount, sentCount, pendingCount = 0, warningError, telegramError } = await processCollege(
        college,
        globalConfig
      );
      totalNew += newCount;
      totalSent += sentCount;
      totalPending += pendingCount;
      if (telegramError) {
        telegramFailedColleges += 1;
      }
      if (warningError) {
        failedColleges += 1;
        collegeResults.push({
          college_id: college.id,
          college_name: college.name,
          notice_url: college.notice_url,
          status: 'error',
          new_notices: newCount,
          sent_count: sentCount,
          pending_notices: pendingCount,
          error_message: warningError,
          telegram_error: telegramError || null,
        });
      } else {
        collegeResults.push({
          college_id: college.id,
          college_name: college.name,
          notice_url: college.notice_url,
          status: telegramError ? 'error' : 'ok',
          new_notices: newCount,
          sent_count: sentCount,
          pending_notices: pendingCount,
          ...(telegramError ? { error_message: `টেলিগ্রাম ত্রুটি: ${telegramError}` } : {}),
          telegram_error: telegramError || null,
        });
      }
    } catch (err: unknown) {
      failedColleges += 1;
      const message = formatReadableFetchError(err);
      console.error(`[Error] ${college.name}: ${message}`);
      await updateCollegeHealth(college, { ok: false, errorMessage: message }, globalConfig);
      collegeResults.push({
        college_id: college.id,
        college_name: college.name,
        notice_url: college.notice_url,
        status: 'error',
        new_notices: 0,
        sent_count: 0,
        error_message: message,
      });
    }
  }

  await maybeSendDailyDigest(globalConfig);
  await maybeSendDeadlineReminders(globalConfig);
  await maybeCleanupOldScanLogs(globalConfig);

  const summaryParts = [
    `${activeColleges.length} টি কলেজ চেক হয়েছে`,
    `নতুন নোটিশ ${totalNew} টি`,
    `টেলিগ্রাম প্রেরিত ${totalSent} টি`,
  ];
  if (totalPending > 0) {
    summaryParts.push(`অপেক্ষমাণ/ব্যর্থ ${totalPending} টি`);
  }
  const hasAnyFailure = failedColleges > 0 || telegramFailedColleges > 0;
  const summaryMsg = summaryParts.join(' · ');
  await saveAutoScanSettingsStatus(hasAnyFailure ? 'partial_error' : 'success', summaryMsg);

  if (activeNormalRunId) {
    await supabase
      .from('test_runs')
      .update({
        status: 'success',
        updated_at: new Date().toISOString(),
        result: {
          mode: 'normal',
          trigger: activeNormalTrigger,
          duration_ms: Date.now() - startedAtMs,
          total_colleges: activeColleges.length,
          new_notices: totalNew,
          sent_count: totalSent,
          pending_notices: totalPending,
          failed_colleges: failedColleges,
          telegram_failed_colleges: telegramFailedColleges,
          college_results: collegeResults,
        },
      })
      .eq('id', activeNormalRunId);
  }

  console.log(
    `\n[Scraper] Finished. New notices: ${totalNew}, Telegram sent: ${totalSent}, Pending: ${totalPending}, Failed colleges: ${failedColleges}, Telegram errors: ${telegramFailedColleges}`
  );
}

main().catch(async (err) => {
  console.error('[Scraper Fatal Error]:', err);
  if (activeNormalRunId) {
    await supabase
      .from('test_runs')
      .update({
        status: 'error',
        updated_at: new Date().toISOString(),
        result: {
          mode: SCRAPE_MODE === 'test' ? 'test' : SCRAPE_MODE === 'baseline' ? 'baseline' : 'normal',
          trigger: activeNormalTrigger,
          error: {
            name: err instanceof Error ? err.name : 'FatalError',
            message: err instanceof Error ? err.message : String(err),
          },
        },
      })
      .eq('id', activeNormalRunId);
  }
  process.exit(1);
});
