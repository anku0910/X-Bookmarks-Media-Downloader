// ==UserScript==
// @name         Anku-X Bookmarks and Media Downloader
// @namespace    local.codex.x-bookmarks-media
// @version      4.1
// @description  Download images from X history/bookmarks and profile media pages.
// @homepageURL  https://github.com/anku0910/Tampermonkey-script
// @supportURL   https://github.com/anku0910/Tampermonkey-script/issues
// @downloadURL  https://raw.githubusercontent.com/anku0910/Tampermonkey-script/main/X-Bookmarks-Media-Downloader.user.js
// @updateURL    https://raw.githubusercontent.com/anku0910/Tampermonkey-script/main/X-Bookmarks-Media-Downloader.user.js
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        GM_download
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      pbs.twimg.com
// @connect      video.twimg.com
// @connect      x.com
// @connect      abs.twimg.com
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const clean = (s) => String(s || 'media').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/\s+/g, ' ').slice(0, 100);
  const safePath = (s) => String(s || 'media').split('/').map(clean).join('/');
  const imageButtonHosts = new WeakMap();
  const mountedImageButtons = new Set();
  const historyOrder = [];
  const historyPosts = new Map();
  const downloadedItems = new Set();
  const autoLikedPostIds = new Set();
  let tweetResultQueryIdPromise = null;
  let downloadedItemsReady = Promise.resolve();
  let historyStartId = null;
  let rememberedDownloadRoot = null;
  let rememberedDownloadRootGranted = false;
  let progressQueue = [];
  let progressRunning = false;
  let progressPanel = null;
  let progressList = null;
  function localDay(timestamp) {
    const date = new Date(timestamp);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  function batchName(author, timestamp, mediaType, order, extension, tags = []) {
    const day = Number.isFinite(timestamp) ? localDay(timestamp) : '日期未知';
    const tagList = (Array.isArray(tags) ? tags : [tags])
      .map((tag) => String(tag || '').replace(/^#/, '').trim())
      .filter(Boolean)
      .map(clean);
    const tagPart = [...new Set(tagList)].join('_');
    const tagSegment = tagPart ? `-${tagPart}` : '';
    return ['twitter', author, `X-${author}-${day}${tagSegment}-${mediaType}-${order}.${extension}`].join('/');
  }

  function postInfo(article) {
    const statusLink = article?.querySelector('a[href*="/status/"]');
    const id = statusLink?.href.match(/\/status\/(\d+)/)?.[1] || 'post';
    const authorLink = [...(article?.querySelectorAll('a[href]') || [])].find((a) => {
      try { return /^\/(?!i\/)[^/]+\/?$/.test(new URL(a.href).pathname); } catch { return false; }
    });
    const author = authorLink ? new URL(authorLink.href).pathname.split('/').filter(Boolean)[0] : 'unknown-author';
    const timeString = article?.querySelector('time')?.dateTime;
    let timestamp = timeString && !Number.isNaN(Date.parse(timeString)) ? Date.parse(timeString) : null;
    if (timestamp === null && /^\d+$/.test(id)) {
      try { timestamp = Number((BigInt(id) >> 22n) + 1288834974657n); } catch { /* keep unknown */ }
    }
    const day = timestamp !== null ? localDay(timestamp) : '日期未知';
    const tags = [...new Set((article?.innerText.match(/#[\p{L}\p{N}_]+/gu) || []).map((x) => clean(x.slice(1))))];
    return { id, author: clean(author), day, tag: tags[0] || '', tags, timestamp };
  }

  function originalImage(img) {
    const src = (typeof img === 'string' ? img : img?.currentSrc || img?.src || '').replace(/&amp;/gi, '&');
    if (!src || !/^https:\/\/pbs\.twimg\.com\/media\//.test(src)) return null;
    try { const u = new URL(src); u.searchParams.set('name', 'orig'); return u.href; } catch { return src; }
  }

  function imageExtension(url, blob = null) {
    const mime = String(blob?.type || '').split(';')[0].toLowerCase();
    const mimeExt = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' }[mime];
    if (mimeExt) return mimeExt;
    try {
      const parsed = new URL(url);
      const format = (parsed.searchParams.get('format') || '').toLowerCase();
      if (format === 'jpeg') return 'jpg';
      if (['jpg', 'png', 'webp', 'gif', 'avif'].includes(format)) return format;
      const ext = parsed.pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
      if (ext === 'jpeg') return 'jpg';
      if (['jpg', 'png', 'webp', 'gif', 'avif'].includes(ext)) return ext;
    } catch { /* fall back to JPEG */ }
    return 'jpg';
  }

  function directVideoUrl(video) {
    const sources = [video?.currentSrc, video?.src, ...[...(video?.querySelectorAll('source') || [])].map((s) => s.src)].filter(Boolean);
    return sources.find((s) => /^https:\/\/video\.twimg\.com\//.test(s) && /\.mp4(?:\?|$)/i.test(s)) || null;
  }

  function requestText(url) {
    return new Promise((resolve, reject) => GM_xmlhttpRequest({
      method: 'GET', url, responseType: 'text', timeout: 30000,
      onload: (response) => response.status >= 200 && response.status < 300 ? resolve(response.responseText || '') : reject(new Error(`X 前端資源回應 HTTP ${response.status}`)),
      onerror: () => reject(new Error('無法讀取 X 前端資源')),
      ontimeout: () => reject(new Error('讀取 X 前端資源逾時')),
    }));
  }

  async function discoverTweetResultQueryId() {
    const fallback = ['zAz9764BcLZOJ0JU2wrd1A', '7xflPyRiUxGVbJd4uWmbfg', 'SgZWKwvBiOKrSC0QeOGvXw'];
    const resources = [...new Set([
      ...performance.getEntriesByType('resource').map((entry) => entry.name),
      ...[...document.scripts].map((script) => script.src),
    ].filter((url) => /(?:abs\.twimg\.com|x\.com).*\.js(?:[?#]|$)/i.test(url)))].slice(-24);
    const sources = await Promise.all(resources.map((resource) => requestText(resource).catch(() => '')));
    for (const source of sources) {
      const match = source.match(/([A-Za-z0-9_-]{20,30})["']?\s*[,}]?\s*["']?TweetResultByRestId/)
        || source.match(/["']TweetResultByRestId["']\s*[:=,]\s*["']([A-Za-z0-9_-]{20,30})["']/);
      if (match?.[1] && !fallback.includes(match[1])) return match[1];
    }
    return fallback[0];
  }

  function tweetResultQueryIds() {
    if (!tweetResultQueryIdPromise) {
      tweetResultQueryIdPromise = discoverTweetResultQueryId().then((current) => [
        current, 'zAz9764BcLZOJ0JU2wrd1A', '7xflPyRiUxGVbJd4uWmbfg', 'SgZWKwvBiOKrSC0QeOGvXw',
      ].filter((id, index, ids) => id && ids.indexOf(id) === index));
    }
    return tweetResultQueryIdPromise;
  }

  async function mediaFromPost(postId) {
    const id = String(postId || '');
    if (!/^\d+$/.test(id)) throw new Error('找不到媒體所屬貼文 ID');
    const features = {
      creator_subscriptions_tweet_preview_api_enabled: true,
      premium_content_api_read_enabled: false,
      communities_web_enable_tweet_community_results_fetch: true,
      c9s_tweet_anatomy_moderator_badge_enabled: true,
      responsive_web_grok_analyze_button_fetch_trends_enabled: false,
      responsive_web_grok_analyze_post_followups_enabled: false,
      responsive_web_jetfuel_frame: false,
      responsive_web_grok_share_attachment_enabled: true,
      articles_preview_enabled: true,
      responsive_web_edit_tweet_api_enabled: true,
      graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
      view_counts_everywhere_api_enabled: true,
      longform_notetweets_consumption_enabled: true,
      responsive_web_twitter_article_tweet_consumption_enabled: true,
      tweet_awards_web_tipping_enabled: false,
      responsive_web_grok_show_grok_translated_post: false,
      responsive_web_grok_analysis_button_from_backend: false,
      creator_subscriptions_quote_tweet_preview_enabled: false,
      freedom_of_speech_not_reach_fetch_enabled: true,
      standardized_nudges_misinfo: true,
      tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
      longform_notetweets_rich_text_read_enabled: true,
      longform_notetweets_inline_media_enabled: true,
      profile_label_improvements_pcf_label_in_post_enabled: true,
      rweb_tipjar_consumption_enabled: true,
      verified_phone_label_enabled: false,
      responsive_web_grok_image_annotation_enabled: true,
      responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
      responsive_web_graphql_timeline_navigation_enabled: true,
      responsive_web_enhance_cards_enabled: false,
    };
    const variables = { tweetId: id, withCommunity: false, includePromotedContent: false, withVoice: false };
    const fieldToggles = { withArticleRichContentState: true, withArticlePlainText: false, withGrokAnalyze: false, withDisallowedReplyControls: false };
    const cookies = Object.fromEntries(document.cookie.split(';').map((v) => v.trim().split('=')));
    const headers = {
      authorization: 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
      'x-csrf-token': decodeURIComponent(cookies.ct0 || ''),
      'x-twitter-active-user': 'yes',
      'x-twitter-client-language': document.documentElement.lang || 'en',
      'content-type': 'application/json',
    };
    if (cookies.gt) headers['x-guest-token'] = cookies.gt;
    else headers['x-twitter-auth-type'] = 'OAuth2Session';
    let result;
    let lastError;
    for (const queryId of await tweetResultQueryIds()) {
      const endpoint = `https://x.com/i/api/graphql/${queryId}/TweetResultByRestId?variables=${encodeURIComponent(JSON.stringify(variables))}&features=${encodeURIComponent(JSON.stringify(features))}&fieldToggles=${encodeURIComponent(JSON.stringify(fieldToggles))}`;
      try {
        result = await new Promise((resolve, reject) => GM_xmlhttpRequest({
          method: 'GET', url: endpoint, headers, responseType: 'json', timeout: 30000,
          onload: (r) => r.status >= 200 && r.status < 300 ? resolve(r.response) : reject(Object.assign(new Error(`X 貼文媒體 API 回應 HTTP ${r.status}`), { status: r.status })),
          onerror: () => reject(new Error('無法取得 X 貼文媒體；請確認 Tampermonkey 已授權 x.com')),
          ontimeout: () => reject(new Error('取得貼文媒體資料逾時')),
        }));
        break;
      } catch (error) {
        lastError = error;
        if (![400, 404].includes(error?.status)) throw error;
      }
    }
    if (!result) throw lastError || new Error('X 貼文媒體 API 沒有可用的 query ID');
    const mediaEntries = [];
    const photoUrls = new Set();
    const visit = (value, seen = new Set()) => {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      const videoInfo = value.video_info || value.videoInfo;
      const variants = videoInfo?.variants || value.variants;
      if (Array.isArray(variants)) mediaEntries.push({ type: value.type || 'video', duration: videoInfo?.duration_millis ? videoInfo.duration_millis / 1000 : null, variants });
      const imageUrl = value.media_url_https || value.media_url || value.url;
      if ((value.type === 'photo' || value.original_info || value.media_url_https) && typeof imageUrl === 'string' && /^https:\/\/pbs\.twimg\.com\/media\//.test(imageUrl)) photoUrls.add(originalImage(imageUrl));
      for (const [key, child] of Object.entries(value)) {
        if (key === 'quoted_status_result' || key === 'retweeted_status_result') continue;
        visit(child, seen);
      }
    };
    visit(result?.data || result);
    const candidates = mediaEntries.flatMap((entry) => entry.variants.filter((v) => v?.content_type === 'video/mp4' && v.url).map((variant) => ({ ...entry, variant })));
    candidates.sort((a, b) => (b.variant.bitrate || 0) - (a.variant.bitrate || 0));
    const video = candidates[0];
    return { url: video?.variant.url || null, type: video?.type || null, duration: video?.duration || null, photos: [...photoUrls] };
  }

  async function videoUrlFromPost(postId) {
    const media = await mediaFromPost(postId);
    if (!media.url) throw new Error('貼文資料中沒有可下載的 MP4 版本');
    return { url: media.url, type: media.type, duration: media.duration };
  }

  async function photoUrlsFromPost(postId) {
    return (await mediaFromPost(postId)).photos;
  }

  function postInfoForImage(img) {
    let card = img?.closest('article');
    let statusLink = img?.closest('a[href*="/status/"]');
    // X's media tab often uses a photo grid without an article element. Search
    // nearby ancestors for the post link and timestamp instead of assuming one.
    let node = img;
    for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) {
      if (!card && node.matches?.('article')) card = node;
      if (!statusLink) statusLink = node.querySelector?.('a[href*="/status/"]') || null;
      if (statusLink && node.querySelector?.('time')) { if (!card) card = node; break; }
    }
    const info = postInfo(card);
    if (statusLink) {
      try {
        const url = new URL(statusLink.href);
        const parts = url.pathname.split('/').filter(Boolean);
        const pos = parts.indexOf('status');
        if (pos > 0) info.author = clean(parts[pos - 1]);
        if (pos >= 0 && parts[pos + 1]) info.id = parts[pos + 1];
      } catch { /* use fallback below */ }
    }
    if (!/^\d+$/.test(info.id)) {
      const routeId = location.pathname.match(/\/status\/(\d+)(?:\/photo\/\d+)?/)?.[1];
      if (routeId) info.id = routeId;
    }
    if (info.author === 'unknown-author') {
      const profile = location.pathname.split('/').filter(Boolean)[0];
      if (profile && profile !== 'i') info.author = clean(profile);
    }
    if (info.day === '日期未知' && /^\d+$/.test(info.id)) {
      try {
        const milliseconds = Number((BigInt(info.id) >> 22n) + 1288834974657n);
        const date = new Date(milliseconds);
        if (!Number.isNaN(date.getTime())) { info.timestamp = milliseconds; info.day = date.toISOString().slice(0, 10); }
      } catch { /* retain unknown date */ }
    }
    if (info.timestamp === null && /^\d+$/.test(info.id)) {
      try { info.timestamp = Number((BigInt(info.id) >> 22n) + 1288834974657n); } catch { /* retain unknown time */ }
    }
    if (card?.innerText) {
      const tags = [...new Set((card.innerText.match(/#[\p{L}\p{N}_]+/gu) || []).map((x) => x.slice(1)))];
      if (tags.length) {
        info.tags = [...new Set(tags.map((tag) => clean(tag)))];
        info.tag = info.tags[0] || '';
      }
    }
    return info;
  }

  function makeName(article, url, suffix = 'image') {
    const p = article?.tagName === 'IMG' ? postInfoForImage(article) : postInfo(article);
    let order = 1;
    if (article?.tagName === 'IMG') {
      order = Number(article.closest('a[href*="/photo/"]')?.href.match(/\/photo\/(\d+)/)?.[1]) || 0;
      if (!order) {
        const images = [...(article.closest('article')?.querySelectorAll('img') || [])].filter(originalImage);
        const position = images.indexOf(article);
        order = position >= 0 ? position + 1 : 1;
      }
    }
    return batchName(p.author, p.timestamp, suffix, order, imageExtension(url), p.tags);
  }

  function xhrBlob(url, onProgress = null) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'blob', timeout: 60000,
        onprogress: (event) => {
          if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
          else onProgress?.(null);
        },
        onload: (r) => {
          if (r.status >= 200 && r.status < 300 && r.response instanceof Blob && r.response.size > 0) resolve(r.response);
          else reject(new Error(`HTTP ${r.status}; ${r.response?.type || '無 MIME'}; ${r.response?.size || 0} bytes`));
        },
        onerror: (e) => reject(new Error(`跨網域 XHR 失敗 (${e?.status || 0} ${e?.statusText || ''})；檢查 Tampermonkey 授權與圖片 URL`)),
        ontimeout: () => reject(new Error('媒體請求逾時')),
      });
    });
  }

  function saveBlob(blob, path) {
    return new Promise((resolve, reject) => {
      try {
        const a = document.createElement('a');
        const filename = safePath(path).replace(/\//g, '_');
        const appleMobile = /iphone|ipad|ipod/i.test(navigator.userAgent);
        let objectUrl = null;
        if (appleMobile) {
          const reader = new FileReader();
          reader.onerror = () => reject(reader.error || new Error('讀取圖片資料失敗'));
          reader.onload = () => {
            a.href = reader.result;
            a.download = filename;
            a.style.display = 'none';
            document.body.append(a);
            a.click();
            a.remove();
            resolve();
          };
          reader.readAsDataURL(blob);
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        a.href = objectUrl;
        a.download = filename;
        a.style.display = 'none';
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => { URL.revokeObjectURL(objectUrl); resolve(); }, 3000);
      } catch (e) { reject(e); }
    });
  }

  function lzwEncode(indices) {
    const clear = 256, end = 257;
    let next = 258, size = 9;
    let dict = new Map();
    const out = [];
    let bits = 0, acc = 0;
    const emit = (code) => {
      acc |= code << bits;
      bits += size;
      while (bits >= 8) { out.push(acc & 255); acc >>>= 8; bits -= 8; }
    };
    emit(clear);
    if (!indices.length) { emit(end); if (bits) out.push(acc & 255); return new Uint8Array(out); }
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const value = indices[i];
      const key = prefix * 256 + value;
      const known = dict.get(key);
      if (known !== undefined) { prefix = known; continue; }
      emit(prefix);
      if (next < 4096) {
        dict.set(key, next++);
        // GIF's encoder adds the threshold code using the current width;
        // switch only once the next free code is beyond that width's range.
        if (next > (1 << size) && size < 12) size++;
      } else {
        emit(clear); dict = new Map(); next = 258; size = 9;
      }
      prefix = value;
    }
    emit(prefix); emit(end);
    if (bits) out.push(acc & 255);
    return new Uint8Array(out);
  }

  function encodeGif(frames, width, height, delayMs) {
    const bytes = [];
    const put16 = (n) => { bytes.push(n & 255, (n >> 8) & 255); };
    const put = (...values) => bytes.push(...values);
    put(...[...`GIF89a`].map((c) => c.charCodeAt(0)));
    put16(width); put16(height); put(0xf7, 0, 0);
    for (let r = 0; r < 8; r++) for (let g = 0; g < 8; g++) for (let b = 0; b < 4; b++) put(Math.round(r * 255 / 7), Math.round(g * 255 / 7), Math.round(b * 255 / 3));
    put(0x21, 0xff, 0x0b, ...[...`NETSCAPE2.0`].map((c) => c.charCodeAt(0)), 0x03, 0x01, 0x00, 0x00, 0x00);
    const delay = Math.max(2, Math.round(delayMs / 10));
    for (const frame of frames) {
      put(0x21, 0xf9, 0x04, 0x04); put16(delay); put(0x00, 0x00);
      put(0x2c); put16(0); put16(0); put16(width); put16(height); put(0x00, 0x08);
      const compressed = lzwEncode(frame);
      for (let i = 0; i < compressed.length; i += 255) {
        const part = compressed.subarray(i, i + 255);
        put(part.length, ...part);
      }
      put(0x00);
    }
    put(0x3b);
    return new Blob([new Uint8Array(bytes)], { type: 'image/gif' });
  }

  function quantizeRgb332(rgba, width, height) {
    const indexed = new Uint8Array(width * height);
    let current = new Float32Array((width + 2) * 3);
    let next = new Float32Array((width + 2) * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const pixel = (y * width + x) * 4;
        const errorIndex = (x + 1) * 3;
        let red = 0, green = 0, blue = 0;
        for (let channel = 0; channel < 3; channel++) {
          const maxLevel = channel === 2 ? 3 : 7;
          const adjusted = Math.max(0, Math.min(255, rgba[pixel + channel] + current[errorIndex + channel]));
          const level = Math.round(adjusted * maxLevel / 255);
          const quantized = Math.round(level * 255 / maxLevel);
          const error = adjusted - quantized;
          if (channel === 0) red = level;
          else if (channel === 1) green = level;
          else blue = level;
          current[errorIndex + 3 + channel] += error * 7 / 16;
          next[errorIndex - 3 + channel] += error * 3 / 16;
          next[errorIndex + channel] += error * 5 / 16;
          next[errorIndex + 3 + channel] += error / 16;
        }
        indexed[y * width + x] = (red << 5) | (green << 2) | blue;
      }
      [current, next] = [next, current];
      next.fill(0);
    }
    return indexed;
  }

  async function videoBlobToGif(blob, duration, onProgress = null) {
    const objectUrl = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true; video.preload = 'auto'; video.src = objectUrl;
    try {
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = () => reject(new Error('瀏覽器無法解碼這段影片'));
        setTimeout(() => reject(new Error('影片中繼資料載入逾時')), 15000);
      });
      if (video.readyState < 2) {
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => { cleanup(); reject(new Error('影片畫格載入逾時')); }, 15000);
          const cleanup = () => { video.removeEventListener('loadeddata', ready); video.removeEventListener('error', failed); clearTimeout(timeout); };
          const ready = () => { cleanup(); resolve(); };
          const failed = () => { cleanup(); reject(new Error('瀏覽器無法解碼這段影片')); };
          video.addEventListener('loadeddata', ready, { once: true });
          video.addEventListener('error', failed, { once: true });
        });
      }
      const seconds = Math.min(10, Number(duration) || video.duration);
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 10.05) throw new Error('影片長度超過 10 秒，保留為 MP4');
      const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const fps = 8, frameCount = Math.min(80, Math.max(1, Math.floor(seconds * fps)));
      const frames = [];
      for (let i = 0; i < frameCount; i++) {
        const at = Math.min(Math.max(0, seconds - 0.02), i / fps);
        await new Promise((resolve, reject) => {
          let timeout;
          const cleanup = () => {
            video.removeEventListener('seeked', done);
            clearTimeout(timeout);
          };
          const done = () => { cleanup(); resolve(); };
          if (Math.abs(video.currentTime - at) < 0.001 && video.readyState >= 2) { resolve(); return; }
          video.addEventListener('seeked', done, { once: true });
          timeout = setTimeout(() => { cleanup(); reject(new Error('讀取影片畫格逾時')); }, 10000);
          video.currentTime = at;
        });
        ctx.drawImage(video, 0, 0, width, height);
        const rgba = ctx.getImageData(0, 0, width, height).data;
        frames.push(quantizeRgb332(rgba, width, height));
        onProgress?.((i + 1) / frameCount);
      }
      return encodeGif(frames, width, height, 1000 / fps);
    } finally { video.removeAttribute('src'); video.load(); URL.revokeObjectURL(objectUrl); }
  }

  async function videoBlobForDownload(media, onProgress = null) {
    let data = media.url ? media : await videoUrlFromPost(media.postId);
    if (!data.type || !Number(data.duration)) {
      try {
        const metadata = await videoUrlFromPost(media.postId);
        data = { ...metadata, ...data, url: data.url || metadata.url, type: data.type || metadata.type, duration: Number(data.duration) || metadata.duration };
      } catch { /* direct MP4 can still be downloaded if metadata lookup is unavailable */ }
    }
    const sourceIsGif = data.type === 'animated_gif' || /\/tweet_video\//i.test(data.url);
    const duration = Number(data.duration) || Number(media.duration) || 0;
    const blob = await xhrBlob(data.url, (progress) => onProgress?.(progress === null ? null : progress * 0.82));
    const convert = sourceIsGif || (duration > 0 && duration < 10);
    if (convert) {
      const gif = await videoBlobToGif(blob, duration, (progress) => onProgress?.(0.82 + progress * 0.16));
      return { blob: gif, extension: '.gif' };
    } else {
      onProgress?.(0.98);
      return { blob, extension: '.mp4' };
    }
  }

  async function downloadVideo(media, path) {
    const result = await videoBlobForDownload(media);
    await saveBlob(result.blob, path.replace(/\.(?:mp4|gif)$/i, result.extension));
  }

  async function downloadFile(url, path) {
    path = safePath(path);
    const blob = await xhrBlob(url);
    if (!blob.type.startsWith('image/') && !blob.type.startsWith('video/')) {
      throw new Error(`伺服器回傳非媒體資料 (${blob.type || 'MIME 未提供'}, ${blob.size} bytes)`);
    }
    await saveBlob(blob, path);
  }

  function gmDownload(url, path) {
    return new Promise((resolve, reject) => {
      try {
        GM_download({
          url, name: safePath(path), saveAs: false, timeout: 60000,
          onload: resolve,
          onerror: (e) => reject(new Error(`瀏覽器資料夾下載失敗：${e?.error || e?.details || 'GM_download error'}`)),
          ontimeout: () => reject(new Error('下載逾時')),
        });
      } catch (e) { reject(e); }
    });
  }

  async function saveToFolder(item) {
    if (item.kind === 'video') {
      const result = await videoBlobForDownload(item);
      const path = item.name.replace(/\.(?:mp4|gif)$/i, result.extension);
      const blobUrl = URL.createObjectURL(result.blob);
      try { await gmDownload(blobUrl, path); }
      finally { setTimeout(() => URL.revokeObjectURL(blobUrl), 5000); }
    } else {
      const blob = await xhrBlob(item.url);
      if (!blob.type.startsWith('image/') || blob.size < 1) throw new Error(`圖片資料無效 (${blob.type || '無 MIME'}, ${blob.size} bytes)`);
      const ext = imageExtension(item.url, blob);
      const path = item.name.replace(/\.[^.]+$/, `.${ext}`);
      const blobUrl = URL.createObjectURL(blob);
      try { await gmDownload(blobUrl, path); }
      finally { setTimeout(() => URL.revokeObjectURL(blobUrl), 5000); }
    }
  }

  async function saveToPickedFolder(item, rootHandle, onProgress = null) {
    let blob;
    let path = item.name;
    if (item.kind === 'video') {
      const result = await videoBlobForDownload(item, onProgress);
      blob = result.blob;
      path = path.replace(/\.(?:mp4|gif)$/i, result.extension);
    } else {
      blob = await xhrBlob(item.url, (progress) => onProgress?.(progress === null ? null : progress * 0.96));
      if (!blob.type.startsWith('image/') || blob.size < 1) throw new Error(`圖片資料無效 (${blob.type || '無 MIME'}, ${blob.size} bytes)`);
      path = path.replace(/\.[^.]+$/, `.${imageExtension(item.url, blob)}`);
    }
    const parts = safePath(path).split('/');
    const filename = parts.pop();
    let directory = rootHandle;
    for (const part of parts) directory = await directory.getDirectoryHandle(part, { create: true });
    const fileHandle = await directory.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    try {
      onProgress?.(0.99);
      await writable.write(blob);
      await writable.close();
      onProgress?.(1);
    } catch (error) {
      try { await writable.abort(); } catch { /* writer may already be closed */ }
      throw error;
    }
  }

  function openDirectoryHandleDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('xbmd-download-directory', 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('handles')) db.createObjectStore('handles');
        if (!db.objectStoreNames.contains('downloads')) db.createObjectStore('downloads');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('無法開啟資料夾記憶資料庫'));
    });
  }

  function downloadRecordKey(item) {
    return `${item.kind}:${safePath(item.name).replace(/\.[^/.]+$/, '').toLocaleLowerCase()}`;
  }

  async function restoreDownloadedItems() {
    try {
      const db = await openDirectoryHandleDb();
      const keys = await new Promise((resolve, reject) => {
        const request = db.transaction('downloads', 'readonly').objectStore('downloads').getAllKeys();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error || new Error('無法讀取下載紀錄'));
      });
      for (const key of keys) downloadedItems.add(key);
      db.close();
    } catch (error) { console.warn('無法還原下載紀錄', error); }
  }

  async function rememberDownloadedItem(item) {
    const key = downloadRecordKey(item);
    downloadedItems.add(key);
    try {
      const db = await openDirectoryHandleDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('downloads', 'readwrite');
        tx.objectStore('downloads').put(Date.now(), key);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('無法保存下載紀錄'));
        tx.onabort = () => reject(tx.error || new Error('無法保存下載紀錄'));
      });
      db.close();
    } catch (error) { console.warn('檔案已下載，但無法保存下載紀錄', error); }
  }

  async function persistDownloadRoot(handle) {
    try {
      const db = await openDirectoryHandleDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('handles', 'readwrite');
        tx.objectStore('handles').put(handle, 'root');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('無法記住下載資料夾'));
      });
      db.close();
    } catch { /* current session can still use the selected handle */ }
  }

  async function restoreDownloadRoot() {
    try {
      const db = await openDirectoryHandleDb();
      const handle = await new Promise((resolve, reject) => {
        const request = db.transaction('handles', 'readonly').objectStore('handles').get('root');
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      db.close();
      if (!handle) return;
      rememberedDownloadRoot = handle;
      rememberedDownloadRootGranted = await handle.queryPermission({ mode: 'readwrite' }) === 'granted';
    } catch { /* a fresh folder selection will be offered when needed */ }
  }

  function pickDownloadRootFromGesture() {
    let selection;
    try { selection = window.showDirectoryPicker({ id: 'xbmd-download-root', mode: 'readwrite' }); }
    catch (error) { return Promise.reject(error); }
    return selection.then(async (handle) => {
      rememberedDownloadRoot = handle;
      rememberedDownloadRootGranted = true;
      await persistDownloadRoot(handle);
      return handle;
    });
  }

  function chooseDownloadRootFromGesture() {
    if (!window.showDirectoryPicker) return Promise.reject(new Error('此瀏覽器不支援資料夾寫入 API，請使用最新版 Chrome 或 Edge。'));
    if (rememberedDownloadRoot && rememberedDownloadRootGranted) return Promise.resolve(rememberedDownloadRoot);
    if (rememberedDownloadRoot?.requestPermission) {
      let permission;
      try { permission = rememberedDownloadRoot.requestPermission({ mode: 'readwrite' }); }
      catch { permission = Promise.resolve('denied'); }
      return permission.then((state) => {
        if (state === 'granted') {
          rememberedDownloadRootGranted = true;
          return rememberedDownloadRoot;
        }
        rememberedDownloadRoot = null;
        return Promise.reject(new Error('上次選取的資料夾授權已失效，請再按一次按鈕選擇 E:\\dw。'));
      });
    }
    return pickDownloadRootFromGesture();
  }

  function registerDownloadLocationCommand() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('設定下載位置', () => {
      showDownloadLocationDialog();
    });
  }

  function showDownloadLocationDialog() {
    document.getElementById('xbmd-location-dialog')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'xbmd-location-dialog';
    Object.assign(overlay.style, { position: 'fixed', inset: '0', zIndex: '2147483647', display: 'grid', placeItems: 'center', background: 'rgba(0,0,0,.55)' });
    const panel = document.createElement('section');
    Object.assign(panel.style, { padding: '20px', background: '#16181c', color: '#fff', border: '1px solid #536471', font: '14px sans-serif' });
    const message = document.createElement('p');
    message.textContent = '請按下按鈕選擇下載根資料夾。';
    const choose = document.createElement('button');
    choose.type = 'button';
    choose.textContent = '選擇下載位置';
    choose.onclick = () => {
      let selection;
      try { selection = pickDownloadRootFromGesture(); }
      catch (error) { overlay.remove(); showDownloadError(new Error(`設定下載位置失敗：${error.message}`)); return; }
      selection.then((handle) => { overlay.remove(); alert(`下載根資料夾已設定：${handle.name}`); })
        .catch((error) => { overlay.remove(); if (error?.name !== 'AbortError') showDownloadError(new Error(`設定下載位置失敗：${error.message}`)); });
    };
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    cancel.style.marginLeft = '8px';
    cancel.onclick = () => overlay.remove();
    panel.append(message, choose, cancel);
    overlay.append(panel);
    document.body.append(overlay);
  }

  function mountProfilePhotosLink() {
    const username = location.pathname.split('/').filter(Boolean)[0];
    if (!username) return;
    const href = `/${username}/media?filter=photo`;
    const mediaPath = `/${username}/media`;
    const link = [...document.querySelectorAll('main nav a[href], main a[href]')].find((anchor) => {
      try { return new URL(anchor.href).pathname.replace(/\/+$/, '') === mediaPath; } catch { return false; }
    });
    if (!link) return;
    link.href = href;
    link.dataset.xbmdProfilePhotos = '1';
    link.setAttribute('aria-label', 'Photo');
    const label = link.querySelector('[dir="auto"], span');
    if (label) label.textContent = 'Photo';
    else link.textContent = 'Photo';
    if (link.dataset.xbmdSpaHandler !== '1') {
      link.addEventListener('click', (event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const destination = new URL(link.href, location.origin);
        history.pushState(history.state, '', `${destination.pathname}${destination.search}${destination.hash}`);
        window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      }, true);
      link.dataset.xbmdSpaHandler = '1';
    }
  }

  function cleanXNavigation() {
    document.getElementById('xbmd-batch-host')?.remove();
    if (isProfileHomeRoute()) mountProfilePhotosLink();
    if (isHistoryRoute()) mountHistoryRangeControl();
    else document.getElementById('xbmd-history-range-host')?.remove();
    if (isProfileMediaRoute()) mountProfileMediaScanControl();
    else document.getElementById('xbmd-profile-scan-host')?.remove();
  }

  function stateSvg() {
    return `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <g class="xbmd-state-download"><path d="M12 16 17.7 10.3 16.29 8.88 13 12.18V2.59h-2v9.59L7.7 8.88 6.29 10.3ZM21 15v3.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 18.5V15h2v3.5c0 .28.22.5.5.5h13a.5.5 0 0 0 .5-.5V15Z" fill="currentColor"/></g>
      <g class="xbmd-state-loading"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="3" opacity=".35"/><path d="M12 3a9 9 0 0 1 9 9" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></g>
      <g class="xbmd-state-failed"><circle cx="12" cy="12" r="10" fill="#f33"/><path d="M12 6v7m0 4v.1" stroke="white" stroke-width="2.5" stroke-linecap="round"/></g>
      <g class="xbmd-state-completed"><path d="m4 12 5 5L20 6" fill="none" stroke="#22c55e" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></g>
    </svg>`;
  }

  function setButtonState(button, state) {
    button.classList.remove('download', 'loading', 'failed', 'completed');
    button.classList.add(state);
  }

  function downloadErrorInfo(error) {
    const message = String(error?.message || error || '未知錯誤');
    if (/完整照片清單|沒有找到其他照片/.test(message)) return { code: 'XBMD-PHOTO-001', title: '無法取得完整照片清單' };
    if (/貼文媒體 API|取得貼文媒體|貼文資料中沒有可下載的 MP4|HTTP 401|HTTP 403|HTTP 404/.test(message)) return { code: 'XBMD-API-001', title: '貼文資料讀取失敗' };
    if (/NotAllowedError|SecurityError|權限|資料夾/.test(`${error?.name || ''} ${message}`)) return { code: 'XBMD-FS-001', title: '資料夾存取失敗' };
    if (/寫入|createWritable|createDirectory|createFile/.test(message)) return { code: 'XBMD-FS-002', title: '檔案寫入失敗' };
    if (/圖片資料無效|非媒體資料|MIME/.test(message)) return { code: 'XBMD-IMG-001', title: '圖片資料格式錯誤' };
    if (/解碼|影片畫格|GIF 編碼|canvas/.test(message)) return { code: 'XBMD-MEDIA-001', title: '媒體解碼或轉檔失敗' };
    if (/HTTP \d+|XHR|網路|逾時|Blob|伺服器回傳/.test(message)) return { code: 'XBMD-NET-001', title: '媒體傳輸失敗' };
    return { code: 'XBMD-DL-999', title: '未分類下載錯誤' };
  }

  function showDownloadError(error, override = null) {
    document.getElementById('xbmd-error-overlay')?.remove();
    const message = String(error?.message || error || '未知錯誤');
    const info = override || downloadErrorInfo(error);
    const overlay = document.createElement('div');
    overlay.id = 'xbmd-error-overlay';
    Object.assign(overlay.style, { position: 'fixed', inset: '0', zIndex: '2147483647', display: 'grid', placeItems: 'center', padding: '20px', background: 'rgba(0,0,0,.68)' });
    const panel = document.createElement('section');
    panel.setAttribute('role', 'alertdialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'xbmd-error-title');
    Object.assign(panel.style, { width: 'min(560px, 100%)', maxHeight: 'min(70vh, 620px)', overflow: 'auto', boxSizing: 'border-box', padding: '22px', background: '#16181c', color: '#f7f9f9', border: '1px solid #536471', boxShadow: '0 12px 48px rgba(0,0,0,.5)', font: '14px/1.5 sans-serif' });
    const heading = document.createElement('h2');
    heading.id = 'xbmd-error-title';
    heading.textContent = '下載失敗';
    Object.assign(heading.style, { margin: '0 0 10px', fontSize: '18px' });
    const code = document.createElement('div');
    code.textContent = `${info.code} · ${info.title}`;
    Object.assign(code.style, { marginBottom: '12px', color: '#fda4af', fontFamily: 'monospace', fontWeight: '700' });
    const details = document.createElement('pre');
    details.textContent = message;
    Object.assign(details.style, { margin: '0 0 18px', padding: '12px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', background: 'rgba(255,255,255,.06)', color: '#d7dce2', font: '12px/1.5 monospace' });
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '關閉';
    Object.assign(close.style, { display: 'block', marginLeft: 'auto', padding: '8px 18px', border: '0', background: '#22c55e', color: '#fff', font: 'bold 13px sans-serif', cursor: 'pointer' });
    close.onclick = () => overlay.remove();
    overlay.onclick = (event) => { if (event.target === overlay) overlay.remove(); };
    panel.append(heading, code, details, close);
    overlay.append(panel);
    document.body.append(overlay);
    close.focus();
  }

  function confirmRedownload(itemCount) {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.id = 'xbmd-redownload-overlay';
      Object.assign(overlay.style, { position: 'fixed', inset: '0', zIndex: '2147483647', display: 'grid', placeItems: 'center', padding: '20px', background: 'rgba(0,0,0,.68)' });
      const panel = document.createElement('section');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      Object.assign(panel.style, { width: 'min(440px, 100%)', boxSizing: 'border-box', padding: '22px', background: '#16181c', color: '#f7f9f9', border: '1px solid #536471', boxShadow: '0 12px 48px rgba(0,0,0,.5)', font: '14px/1.5 sans-serif' });
      const heading = document.createElement('h2');
      heading.textContent = '媒體已下載';
      Object.assign(heading.style, { margin: '0 0 8px', fontSize: '18px' });
      const message = document.createElement('p');
      message.textContent = `此貼文的 ${itemCount} 張照片都已下載。再次下載會覆寫相同檔名的檔案。`;
      Object.assign(message.style, { margin: '0 0 18px' });
      const actions = document.createElement('div');
      Object.assign(actions.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px' });
      const skip = document.createElement('button');
      skip.type = 'button';
      skip.textContent = '略過';
      const again = document.createElement('button');
      again.type = 'button';
      again.textContent = '再次下載';
      for (const button of [skip, again]) Object.assign(button.style, { border: '0', padding: '9px 14px', background: button === again ? '#22c55e' : '#30343b', color: '#fff', font: 'bold 13px sans-serif', cursor: 'pointer' });
      const finish = (shouldRedownload) => {
        document.removeEventListener('keydown', onKeyDown, true);
        overlay.remove();
        resolve(shouldRedownload);
      };
      const onKeyDown = (event) => { if (event.key === 'Escape') finish(false); };
      skip.onclick = () => finish(false);
      again.onclick = () => finish(true);
      overlay.onclick = (event) => { if (event.target === overlay) finish(false); };
      actions.append(skip, again);
      panel.append(heading, message, actions);
      overlay.append(panel);
      document.body.append(overlay);
      document.addEventListener('keydown', onKeyDown, true);
      skip.focus();
    });
  }

  function ensureProgressPanel() {
    if (progressPanel?.isConnected) return;
    progressPanel = document.createElement('section');
    progressPanel.setAttribute('aria-live', 'polite');
    Object.assign(progressPanel.style, {
      position: 'fixed', right: '0', bottom: '0', top: 'auto', width: 'min(300px, 42vw)', maxHeight: '50vh',
      overflow: 'hidden', zIndex: '2147483647', display: 'flex', flexDirection: 'column', gap: '6px',
      padding: '8px', background: 'rgba(10,10,10,.14)', color: 'rgba(255,255,255,.78)', font: '12px/1.35 sans-serif',
      pointerEvents: 'none', boxSizing: 'border-box', borderRadius: '0',
    });
    const heading = document.createElement('div');
    heading.textContent = 'X 媒體下載';
    heading.style.fontWeight = '700';
    progressList = document.createElement('div');
    Object.assign(progressList.style, { display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', gap: '5px', overflowY: 'auto', maxHeight: '45vh', pointerEvents: 'none' });
    progressPanel.append(heading, progressList);
    document.body.append(progressPanel);
  }

  function createProgressEntry(name) {
    ensureProgressPanel();
    const card = document.createElement('div');
    card.dataset.state = 'waiting';
    Object.assign(card.style, { padding: '5px 7px', background: 'rgba(45,45,45,.18)', borderRadius: '0', boxSizing: 'border-box', pointerEvents: 'none' });
    const title = document.createElement('div');
    title.textContent = name.split('/').pop();
    Object.assign(title.style, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginBottom: '4px' });
    const track = document.createElement('div');
    Object.assign(track.style, { height: '5px', background: 'rgba(160,160,160,.2)', overflow: 'hidden', borderRadius: '0', pointerEvents: 'none' });
    const bar = document.createElement('div');
    Object.assign(bar.style, { width: '0%', height: '100%', background: 'rgba(34,197,94,.68)', transition: 'width .12s linear', pointerEvents: 'none' });
    track.append(bar);
    const status = document.createElement('div');
    status.textContent = '等待中';
    Object.assign(status.style, { marginTop: '3px', color: 'rgba(255,255,255,.72)', fontSize: '11px', pointerEvents: 'none' });
    card.append(title, track, status);
    progressList.append(card);
    progressList.scrollTop = progressList.scrollHeight;
    while (progressList.children.length > 6) {
      const removable = [...progressList.children].find((entry) => entry.dataset.state === 'complete' || entry.dataset.state === 'failed');
      if (!removable) break;
      removable.remove();
    }
    return { card, bar, status };
  }

  function enqueueProgressDownload(name, task) {
    const entry = createProgressEntry(name);
    return new Promise((resolve, reject) => {
      progressQueue.push({ ...entry, name, task, resolve, reject });
      processProgressQueue();
    });
  }

  async function processProgressQueue() {
    if (progressRunning) return;
    progressRunning = true;
    try {
      while (progressQueue.length) {
        const job = progressQueue.shift();
        job.card.dataset.state = 'active';
        job.status.textContent = '下載中… 0%';
        try {
          await job.task((fraction) => {
            if (fraction === null || !Number.isFinite(fraction)) {
              job.status.textContent = '下載中…';
              job.bar.style.width = '35%';
              return;
            }
            const percent = Math.max(0, Math.min(100, Math.round(fraction * 100)));
            job.status.textContent = `下載中… ${percent}%`;
            job.bar.style.width = `${percent}%`;
          });
          job.card.dataset.state = 'complete';
          job.bar.style.width = '100%';
          job.status.textContent = '完成';
          job.resolve();
          await sleep(300);
        } catch (error) {
          job.card.dataset.state = 'failed';
          job.bar.style.background = '#ef4444';
          job.status.textContent = `失敗：${error.message || error}`;
          job.reject(error);
          await sleep(700);
        }
      }
    } finally {
      progressRunning = false;
      if (progressPanel?.isConnected && progressQueue.length === 0) {
        setTimeout(() => {
          if (progressQueue.length === 0 && !progressRunning) {
            progressPanel?.remove();
            progressPanel = null;
            progressList = null;
          }
        }, 2200);
      }
    }
  }

  function flatTwitterPath(path) {
    return ['twitter', safePath(path).split('/').pop()].join('/');
  }

  function downloadWithProgress(item, rootHandle, flat = false) {
    likePostForItem(item);
    const target = flat ? { ...item, name: flatTwitterPath(item.name) } : item;
    return enqueueProgressDownload(target.name, (onProgress) => saveToPickedFolder(target, rootHandle, onProgress))
      .then(async (result) => {
        await rememberDownloadedItem(item);
        likePostForItem(item);
        return result;
      });
  }

  const isDownloaded = (item) => downloadedItems.has(downloadRecordKey(item));

  function installActionButtonStyle() {
    if (document.getElementById('xbmd-action-style')) return;
    const style = document.createElement('style');
    style.id = 'xbmd-action-style';
    style.textContent = `
      .xbmd-tweet-download { cursor:pointer !important; border-radius:0 !important; }
      .xbmd-tweet-download * { border-radius:0 !important; }
      article [data-testid="tweetPhoto"],
      article [data-testid="tweetPhoto"] *,
      article [data-testid="videoPlayer"],
      article [data-testid="videoPlayer"] * { border-radius:0 !important; }
      .xbmd-tweet-download:hover { color:#22c55e !important; }
      .xbmd-tweet-download:hover > div { background-color:rgba(34,197,94,.16) !important; }
      .xbmd-tweet-download:active > div { background-color:rgba(56,211,92,.24) !important; }
      .xbmd-tweet-download svg g { display:none; }
      .xbmd-tweet-download.download svg .xbmd-state-download,
      .xbmd-tweet-download.loading svg .xbmd-state-loading,
      .xbmd-tweet-download.failed svg .xbmd-state-failed,
      .xbmd-tweet-download.completed svg .xbmd-state-completed { display:unset; }
      .xbmd-tweet-download.loading svg { animation:xbmd-spin 1s linear infinite; }
      @keyframes xbmd-spin { to { transform:rotate(360deg); } }
    `;
    document.head.append(style);
  }

  function installCaffeineTheme() {
    let style = document.getElementById('xbmd-caffeine-theme');
    if (!style) {
      style = document.createElement('style');
      style.id = 'xbmd-caffeine-theme';
      (document.head || document.documentElement).append(style);
    }
    const themeCss = `
      :root, body {
        color-scheme: dark;
        --xbmd-green: #22c55e;
        --xbmd-green-end: #38d35c;
        --xbmd-green-gradient: linear-gradient(110deg, #22c55e, #38d35c, #22c55e);
      }
      @keyframes xbmd-green-shift { from { background-position: 0% 50%; } to { background-position: 100% 50%; } }
      body { background-color:#000 !important; }
      *, *::before, *::after { border-radius:0 !important; }
      main [data-testid="tweetPhoto"], main [data-testid="videoPlayer"], main [data-testid="card.wrapper"],
      main img[src*="pbs.twimg.com/media"], main video,
      main a[href*="/status/"][href*="/photo/"], main a[href*="/status/"][href*="/photo/"] *,
      #react-root article [data-testid="tweetPhoto"], #react-root article [data-testid="videoPlayer"],
      #react-root article [data-testid="card.wrapper"], #react-root article img[src*="pbs.twimg.com/media"],
      #react-root article video, #react-root article a[href*="/photo/"] { border-radius:0 !important; }
      input, textarea, [contenteditable="true"] { border-radius:0 !important; }
      [aria-current="page"], [aria-selected="true"] {
        color:#22c55e !important; background-color:rgba(34,197,94,.16) !important;
      }
      button[data-testid="tweetButton"], button[data-testid="tweetButtonInline"] {
        color:#f4fff6 !important; background-image:var(--xbmd-green-gradient) !important;
        background-size:200% 200% !important; animation:xbmd-green-shift 5s ease-in-out infinite alternate;
        border:0 !important; border-radius:0 !important;
      }
      a:focus-visible, button:focus-visible, [role="button"]:focus-visible {
        outline:2px solid var(--xbmd-green) !important; outline-offset:2px;
      }
      .xbmd-tweet-download:hover, main a:hover { color:#22c55e; }
      a[href="/i/jf/creators/studio"], a[href="/i/grok"] { display:none !important; }
      [id="base-ui-_R_1tb9bid68ml56_"], [id="base-ui-_R_1ub9bid68ml56_"] {
        display:none !important;
      }
    `;
    if (style.textContent !== themeCss) style.textContent = themeCss;
  }

  function articleMedia(article) {
    const info = postInfo(article);
    const items = [];
    let imageIndex = 0;
    for (const img of article.querySelectorAll('img')) {
      const url = originalImage(img);
      if (url) {
        imageIndex++;
        const photoIndex = Number(img.closest('a[href*="/photo/"]')?.href.match(/\/photo\/(\d+)/)?.[1]) || imageIndex;
        items.push({ kind: 'image', url, postId: info.id, article, name: batchName(info.author, info.timestamp, 'image', photoIndex, imageExtension(url), info.tags) });
      }
    }
    for (const [i, video] of [...article.querySelectorAll('video')].entries()) {
      const url = directVideoUrl(video);
      items.push({ kind: 'video', url, postId: info.id, article, type: url && /\/tweet_video\//i.test(url) ? 'animated_gif' : 'video', duration: Number.isFinite(video.duration) ? video.duration : null, name: batchName(info.author, info.timestamp, 'video', i + 1, 'mp4', info.tags) });
    }
    return items;
  }

  function photoItemsForPost(article, info, currentItem) {
    const photos = new Map();
    if (article) {
      for (const item of articleMedia(article)) if (item.kind === 'image') photos.set(item.url, item);
    }
    for (const link of document.querySelectorAll('a[href*="/status/"][href*="/photo/"]')) {
      let match;
      try { match = new URL(link.href).pathname.match(/\/status\/(\d+)\/photo\/(\d+)/); } catch { continue; }
      if (!match || match[1] !== info.id) continue;
      const img = link.querySelector('img');
      const url = originalImage(img);
      if (!url || photos.has(url)) continue;
      const order = Number(match[2]) || photos.size + 1;
      photos.set(url, { kind: 'image', url, postId: info.id, article, name: batchName(info.author, info.timestamp, 'image', order, imageExtension(url), info.tags) });
    }
    if (!photos.has(currentItem.url)) photos.set(currentItem.url, currentItem);
    return [...photos.values()].sort((a, b) => {
      const order = (item) => Number(item.name.match(/-image-(\d+)\.[^.]+$/)?.[1]) || 0;
      return order(a) - order(b);
    });
  }

  function likePostForItem(item) {
    const id = String(item.postId || '');
    if (!/^\d+$/.test(id) || autoLikedPostIds.has(id)) return;
    let container = item.article?.isConnected ? item.article : null;
    const hasPostLink = (node) => [...(node?.querySelectorAll('a[href*="/status/"]') || [])].some((link) => {
      try { return new URL(link.href).pathname.match(/\/status\/(\d+)/)?.[1] === id; } catch { return false; }
    });
    if (container && !hasPostLink(container)) container = null;
    if (!container) {
      for (const link of document.querySelectorAll('a[href*="/status/"]')) {
        let matches = false;
        try { matches = new URL(link.href).pathname.match(/\/status\/(\d+)/)?.[1] === id; } catch { /* skip invalid links */ }
        if (!matches) continue;
        for (let node = link.parentElement, depth = 0; node && depth < 12; node = node.parentElement, depth++) {
          if (node.querySelector('button[data-testid="like"], button[data-testid="unlike"]')) { container = node; break; }
        }
        if (container) break;
      }
    }
    if (!container) return;
    if (container.querySelector('button[data-testid="unlike"]')) { autoLikedPostIds.add(id); return; }
    const button = container.querySelector('button[data-testid="like"]');
    if (!button) return;
    button.click();
    autoLikedPostIds.add(id);
  }

  function isProfileHomeRoute() { return /^\/(?!i\/)[^/]+(?:\/with_replies|\/media)?\/?$/.test(location.pathname); }
  function isPhotoViewerRoute() { return /^\/(?!i\/)[^/]+\/status\/\d+\/photo\/\d+\/?$/.test(location.pathname); }
  function isHistoryRoute() { return /^\/i\/(?:history|bookmarks)(?:\/|$)/.test(location.pathname); }
  function isProfileMediaRoute() { return /^\/(?!i\/)[^/]+\/media\/?$/.test(location.pathname); }

  function captureHistoryArticles() {
    if (!isHistoryRoute()) return;
    for (const article of document.querySelectorAll('article')) {
      const info = postInfo(article);
      if (!/^\d+$/.test(info.id)) continue;
      if (!historyPosts.has(info.id)) {
        historyPosts.set(info.id, { id: info.id, author: info.author, media: new Map() });
        historyOrder.push(info.id);
      }
      const post = historyPosts.get(info.id);
      post.author = info.author;
      for (const item of articleMedia(article)) {
        const filename = item.name.split('/').pop();
        const name = ['twitter', info.author, filename].join('/');
        const key = item.kind === 'video' ? filename : item.url;
        post.media.set(key, { ...item, name, postId: info.id });
      }
    }
  }

  function currentBoundaryPost() {
    for (const article of document.querySelectorAll('article')) {
      const rect = article.getBoundingClientRect();
      if (rect.bottom > 80 && rect.top < innerHeight - 40) {
        const id = article.querySelector('a[href*="/status/"]')?.href.match(/\/status\/(\d+)/)?.[1];
        if (id) return id;
      }
    }
    return null;
  }

  async function downloadSelectedHistoryRange(button, endId, rootHandle) {
    const startIndex = historyOrder.indexOf(historyStartId);
    const endIndex = historyOrder.indexOf(endId);
    if (startIndex < 0 || endIndex < 0) throw new Error('選取的貼文不在已掃描範圍內，請重新設定起點和終點。');
    const from = Math.min(startIndex, endIndex), to = Math.max(startIndex, endIndex);
    const items = [], seen = new Set();
    for (const id of historyOrder.slice(from, to + 1)) {
      const post = historyPosts.get(id);
      for (const item of post?.media.values() || []) {
        const key = item.kind === 'video' ? `video:${item.postId}:${item.name}` : `image:${item.url}`;
        if (!seen.has(key)) { seen.add(key); items.push(item); }
      }
    }
    if (!items.length) throw new Error('兩個選取點之間沒有已載入的媒體。');
    await downloadedItemsReady;
    const pendingItems = items.filter((item) => !isDownloaded(item));
    if (!pendingItems.length) { alert(`已下載 ${items.length} 個媒體，沒有新檔案需要下載。`); return; }
    if (!confirm(`選取了 ${to - from + 1} 篇貼文、${pendingItems.length} 個未下載媒體（略過 ${items.length - pendingItems.length} 個）。將存入 twitter/作者ID/。開始？`)) return;
    let completed = 0;
    const errors = [];
    for (const item of pendingItems) {
      button.textContent = `下載 ${completed + errors.length + 1}/${pendingItems.length}`;
      try { await downloadWithProgress(item, rootHandle); completed++; }
      catch (error) { errors.push(`${item.name}: ${error.message}`); }
      await sleep(250);
    }
    if (errors.length) showDownloadError(new Error(`已成功下載 ${completed}/${pendingItems.length} 個檔案，略過 ${items.length - pendingItems.length} 個已下載檔案。\n${errors.slice(0, 6).join('\n')}`), { code: 'XBMD-BATCH-001', title: `批次下載部分失敗（${errors.length} 個）` });
    else alert(`下載完成：${completed}/${pendingItems.length} 個檔案；已略過 ${items.length - pendingItems.length} 個已下載檔案。`);
  }

  function collectProfileMedia(items) {
    const imageNumbers = new Map();
    for (const img of document.querySelectorAll('img')) {
      const url = originalImage(img);
      if (!url) continue;
      const info = postInfoForImage(img);
      const photoIndex = Number(img.closest('a[href*="/photo/"]')?.href.match(/\/photo\/(\d+)/)?.[1]) || (imageNumbers.get(info.id) || 0) + 1;
      imageNumbers.set(info.id, Math.max(imageNumbers.get(info.id) || 0, photoIndex));
      const item = { kind: 'image', url, postId: info.id, article: img.closest('article'), name: batchName(info.author, info.timestamp, 'image', photoIndex, imageExtension(url), info.tags) };
      items.set(`image:${url}`, item);
    }
    for (const video of document.querySelectorAll('video')) {
      const url = directVideoUrl(video);
      const info = postInfoForImage(video);
      if (!info.id || info.id === 'post') continue;
      const name = batchName(info.author, info.timestamp, 'video', 1, 'mp4', info.tags);
      const item = { kind: 'video', url, postId: info.id, article: video.closest('article'), type: url && /\/tweet_video\//i.test(url) ? 'animated_gif' : 'video', duration: Number.isFinite(video.duration) ? video.duration : null, name };
      items.set(`video:${info.id}`, item);
    }
  }

  function collectAllScanItems() {
    const items = new Map();
    if (isHistoryRoute()) {
      captureHistoryArticles();
      for (const id of historyOrder) {
        const post = historyPosts.get(id);
        for (const media of post?.media.values() || []) {
          const key = media.kind === 'video' ? `video:${media.postId}:${media.name}` : `image:${media.url}`;
          items.set(key, media);
        }
      }
    } else collectProfileMedia(items);
    return items;
  }

  function getBatchScrollContainer() {
    const markers = [...document.querySelectorAll('article, img, video')].filter((node) =>
      node.matches('article,video') || (node.tagName === 'IMG' && originalImage(node))
    );
    let node = markers[markers.length - 1] || document.querySelector('main');
    for (; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const overflowY = getComputedStyle(node).overflowY;
      if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 24) return node;
    }
    return document.scrollingElement || document.documentElement;
  }

  function getBatchScrollMetrics(container) {
    const isDocument = container === document.scrollingElement || container === document.documentElement || container === document.body;
    return isDocument
      ? { position: window.scrollY, height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0), viewport: innerHeight, isDocument: true }
      : { position: container.scrollTop, height: container.scrollHeight, viewport: container.clientHeight, isDocument: false };
  }

  function setBatchScrollPosition(container, position) {
    const isDocument = container === document.scrollingElement || container === document.documentElement || container === document.body;
    if (isDocument) window.scrollTo(0, position);
    else container.scrollTop = position;
  }

  async function scanAndDownloadAll(button, rootHandle, continueFromCurrent = false) {
    if (button.dataset.running) return;
    await downloadedItemsReady;
    const isHistory = isHistoryRoute();
    const originalContainer = getBatchScrollContainer();
    const originalPosition = getBatchScrollMetrics(originalContainer).position;
    const items = new Map();
    const maxSteps = 2500;
    let idleAtBottom = 0;
    let continueStartIndex = 0;
    button.dataset.running = '1';
    button.disabled = true;
    try {
      if (continueFromCurrent) {
        captureHistoryArticles();
        const startId = currentBoundaryPost();
        continueStartIndex = historyOrder.indexOf(startId);
        if (continueStartIndex < 0) throw new Error('目前位置找不到書籤貼文，請將貼文捲到畫面中再按。');
      }
      if (!confirm(isHistory
        ? continueFromCurrent
          ? '將從目前畫面中的書籤開始往下掃描並下載，已下載檔案會略過。開始？'
          : '將自動捲動載入所有書籤，並存入 twitter/作者ID/；已下載檔案會略過。開始？'
        : '將自動捲動載入此媒體頁，並存入 twitter/作者ID/；檔名依序包含貼文時間、貼文 ID 與照片順序。開始？')) return;
      if (!continueFromCurrent) {
        setBatchScrollPosition(getBatchScrollContainer(), 0);
        await sleep(500);
      }
      for (let step = 0; step < maxSteps; step++) {
        const beforeItems = items.size;
        const beforePosts = isHistory ? historyOrder.length : document.querySelectorAll('article').length;
        for (const [key, value] of collectAllScanItems()) items.set(key, value);
        button.textContent = `掃描中：${isHistory ? historyOrder.length : beforePosts} 篇貼文／${items.size} 個媒體`;
        const beforeContainer = getBatchScrollContainer();
        const beforeMetrics = getBatchScrollMetrics(beforeContainer);
        const beforeY = beforeMetrics.position;
        const beforeHeight = beforeMetrics.height;
        setBatchScrollPosition(beforeContainer, beforeY + Math.max(400, Math.floor(beforeMetrics.viewport * 0.8)));
        await sleep(900);
        for (const [key, value] of collectAllScanItems()) items.set(key, value);
        const afterContainer = getBatchScrollContainer();
        const afterMetrics = getBatchScrollMetrics(afterContainer);
        const afterHeight = afterMetrics.height;
        const atBottom = afterMetrics.position + afterMetrics.viewport >= afterHeight - 8;
        const noNewContent = items.size === beforeItems && (isHistory ? historyOrder.length : document.querySelectorAll('article').length) === beforePosts;
        if (atBottom && noNewContent && afterMetrics.position <= beforeY + 2 && afterHeight <= beforeHeight + 2) idleAtBottom++;
        else idleAtBottom = 0;
        if (idleAtBottom >= 3) break;
      }
      const allItems = [...items.values()].filter((item) => !continueFromCurrent || historyOrder.indexOf(item.postId) >= continueStartIndex);
      if (!allItems.length) throw new Error('沒有找到可下載的媒體。請確認書籤或媒體分頁已載入。');
      const pendingItems = allItems.filter((item) => !isDownloaded(item));
      const skipped = allItems.length - pendingItems.length;
      setBatchScrollPosition(originalContainer, originalPosition);
      if (!pendingItems.length) { alert(`掃描到 ${allItems.length} 個媒體，全部已下載；已略過重複檔案。`); return; }
      button.textContent = `下載中：0/${pendingItems.length}`;
      let completed = 0;
      const errors = [];
      for (const item of pendingItems) {
        button.textContent = `下載中：${completed + errors.length + 1}/${pendingItems.length}`;
        try { await downloadWithProgress(item, rootHandle); completed++; }
        catch (error) { errors.push(`${item.name}: ${error.message}`); }
        await sleep(250);
      }
      if (errors.length) showDownloadError(new Error(`已成功下載 ${completed}/${pendingItems.length} 個檔案，略過 ${skipped} 個已下載檔案。\n${errors.slice(0, 8).join('\n')}`), { code: 'XBMD-BATCH-001', title: `批次下載部分失敗（${errors.length} 個）` });
      else alert(`掃描下載完成：${completed}/${pendingItems.length} 個檔案；已略過 ${skipped} 個已下載檔案。`);
    } catch (error) {
      showDownloadError(error);
    } finally {
      setBatchScrollPosition(originalContainer, originalPosition);
      delete button.dataset.running;
      button.disabled = false;
      button.textContent = continueFromCurrent ? '從目前位置繼續掃描' : isHistory ? '掃描並下載全部書籤' : '掃描並下載全部媒體';
    }
  }

  function addBatchButton(root, isHistory) {
    const add = (continueFromCurrent) => {
      const selector = continueFromCurrent ? '[data-xbmd-continue-scan]' : '[data-xbmd-full-scan]';
      if (root.querySelector(selector)) return;
      const button = document.createElement('button');
      button.type = 'button';
      if (continueFromCurrent) button.dataset.xbmdContinueScan = '1';
      else button.dataset.xbmdFullScan = '1';
      button.textContent = continueFromCurrent ? '從目前位置繼續掃描' : isHistory ? '掃描並下載全部書籤' : '掃描並下載全部媒體';
      button.setAttribute('aria-label', button.textContent);
      Object.assign(button.style, { minWidth: '190px', padding: '12px 15px', border: '0', borderRadius: '0', background: 'linear-gradient(110deg,#166534,#14532d,#166534)', backgroundSize: '200% 200%', animation: 'xbmd-green-shift 5s ease-in-out infinite alternate', color: '#fff', font: 'bold 13px sans-serif', cursor: 'pointer', boxShadow: 'none' });
      button.addEventListener('click', (event) => {
        event.preventDefault(); event.stopPropagation();
        chooseDownloadRootFromGesture()
          .then((rootHandle) => scanAndDownloadAll(button, rootHandle, continueFromCurrent))
          .catch((error) => { if (error?.name !== 'AbortError') showDownloadError(new Error(`無法選擇下載資料夾：${error.message}`)); });
      });
      root.append(button);
    };
    add(false);
    if (isHistory) add(true);
  }

  function makeBatchHost(id) {
    const host = document.createElement('div');
    host.id = id;
    Object.assign(host.style, { position: 'fixed', right: '16px', bottom: '16px', zIndex: '2147483647' });
    const root = host.attachShadow({ mode: 'open' });
    const themeStyle = document.createElement('style');
    themeStyle.textContent = '@keyframes xbmd-green-shift{from{background-position:0% 50%}to{background-position:100% 50%}}:host{display:flex;flex-direction:column;align-items:stretch;gap:8px}button{border-radius:0!important;background:linear-gradient(110deg,#166534,#14532d,#166534);background-size:200% 200%;animation:xbmd-green-shift 5s ease-in-out infinite alternate}button:hover:not(:disabled){filter:brightness(1.18)}button:disabled{opacity:.65}';
    root.append(themeStyle);
    document.body.append(host);
    return { host, root };
  }

  function mountHistoryRangeControl() {
    if (!isHistoryRoute() || !document.body) return;
    let host = document.getElementById('xbmd-history-range-host');
    if (!host) {
      const control = makeBatchHost('xbmd-history-range-host');
      host = control.host;
      const root = control.root;
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-label', '選取下載起點和終點');
      Object.assign(button.style, { minWidth: '190px', padding: '12px 15px', border: '0', borderRadius: '0', background: 'linear-gradient(110deg,#166534,#14532d,#166534)', backgroundSize: '200% 200%', animation: 'xbmd-green-shift 5s ease-in-out infinite alternate', color: '#fff', font: 'bold 13px sans-serif', cursor: 'pointer', boxShadow: 'none' });
      button.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (button.dataset.running) return;
        captureHistoryArticles();
        const boundaryId = currentBoundaryPost();
        if (!boundaryId) { alert('目前畫面沒有可選取的貼文，請將貼文捲到畫面中再按。'); return; }
        if (!historyStartId) {
          historyStartId = boundaryId;
          button.textContent = `起點已選 ${boundaryId}；捲到終點再按`;
          return;
        }
        let folderPromise;
        try { folderPromise = chooseDownloadRootFromGesture(); }
        catch (error) { showDownloadError(new Error(`無法選擇下載資料夾：${error.message}`)); return; }
        button.dataset.running = '1';
        button.disabled = true;
        button.textContent = '選取資料夾…';
        try {
          const rootHandle = await folderPromise;
          button.textContent = '準備下載…';
          await downloadSelectedHistoryRange(button, boundaryId, rootHandle);
        }
        catch (error) { showDownloadError(error); }
        finally {
          historyStartId = null;
          delete button.dataset.running;
          button.disabled = false;
          button.textContent = '選起點，再選下載終點';
        }
      });
      button.textContent = '選起點，再選下載終點';
      root.append(button);
      addBatchButton(root, true);
    }
  }

  function mountProfileMediaScanControl() {
    if (!isProfileMediaRoute() || !document.body || document.getElementById('xbmd-profile-scan-host')) return;
    const { root } = makeBatchHost('xbmd-profile-scan-host');
    addBatchButton(root, false);
  }

  function mountTweetActionButtons() {
    installActionButtonStyle();
    for (const article of document.querySelectorAll('article')) {
      if (article.querySelector('.xbmd-tweet-download')) continue;
      if (!articleMedia(article).length) continue;
      const share = article.querySelector('[data-testid="share"]');
      if (!share?.parentElement) continue;
      const button = share.cloneNode(true);
      button.classList.add('xbmd-tweet-download', 'download');
      button.dataset.testid = 'xbmd-download';
      button.setAttribute('role', 'button');
      button.setAttribute('aria-label', '下載這則貼文的媒體');
      button.setAttribute('title', '下載這則貼文的媒體');
      const svg = button.querySelector('svg');
      if (svg) svg.outerHTML = stateSvg(); else button.insertAdjacentHTML('afterbegin', stateSvg());
      button.addEventListener('click', async (event) => {
        event.preventDefault(); event.stopPropagation();
        if (button.classList.contains('loading')) return;
        let rootPromise;
        try { rootPromise = chooseDownloadRootFromGesture(); }
        catch (error) { showDownloadError(new Error(`無法選擇下載資料夾：${error.message}`)); return; }
        setButtonState(button, 'loading');
        try {
          const rootHandle = await rootPromise;
          await downloadedItemsReady;
          const mediaItems = articleMedia(article);
          const pendingItems = mediaItems.filter((item) => !isDownloaded(item));
          if (!pendingItems.length) {
            alert('這篇貼文的媒體都已下載，已略過重複檔案。');
            setButtonState(button, 'completed');
            setTimeout(() => setButtonState(button, 'download'), 2500);
            return;
          }
          for (const item of pendingItems) {
            await downloadWithProgress(item, rootHandle, true);
          }
          setButtonState(button, 'completed');
          setTimeout(() => setButtonState(button, 'download'), 2500);
        } catch (error) {
          setButtonState(button, 'failed');
          showDownloadError(error);
          setTimeout(() => setButtonState(button, 'download'), 3500);
        }
      });
      share.parentElement.insertBefore(button, share.nextSibling);
    }
  }

  function mountPerImageButtons() {
    if (!document.body) return;
    const viewerOpen = /\/photo\/\d+/.test(location.pathname) || [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].some((dialog) => {
      const style = getComputedStyle(dialog);
      const rect = dialog.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    });
    for (const media of document.querySelectorAll('img,video')) {
      const isImage = media.tagName === 'IMG';
      if ((isImage && !originalImage(media)) || (!isImage && !directVideoUrl(media) && !media.closest('article')) || imageButtonHosts.has(media)) continue;
      const host = document.createElement('div');
      const sourceUrl = isImage ? originalImage(media) : directVideoUrl(media);
      const info = isImage ? postInfoForImage(media) : postInfo(media.closest('article'));
      const recordName = isImage
        ? makeName(media, sourceUrl)
        : batchName(info.author, info.timestamp, 'video', 1, 'mp4', info.tags);
      host.dataset.downloadKey = downloadRecordKey({ kind: isImage ? 'image' : 'video', name: recordName });
      const button = document.createElement('button');
      button.type = 'button';
      button.title = isImage ? '下載圖片' : '下載影片';
      button.setAttribute('aria-label', button.title);
      button.className = 'xbmd-tweet-download download';
      button.innerHTML = stateSvg();
      Object.assign(button.style, { width: '22px', height: '22px', padding: '4px', border: '0', outline: '0', borderRadius: '0', background: 'rgba(96,96,96,.2)', color: '#fff', cursor: 'pointer', boxShadow: 'none' });
      button.querySelector('svg')?.setAttribute('width', '14');
      button.querySelector('svg')?.setAttribute('height', '14');
      if (!isImage) {
        const external = document.createElement('a');
        external.className = 'xbmd-external-video';
        external.textContent = '↗';
        external.title = '使用外部網站下載影片';
        external.setAttribute('aria-label', external.title);
        external.target = '_blank';
        external.rel = 'noopener noreferrer';
        Object.assign(external.style, { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '22px', height: '22px', boxSizing: 'border-box', border: '0', borderRadius: '0', background: 'rgba(96,96,96,.2)', color: '#fff', font: 'bold 15px/22px sans-serif', textDecoration: 'none', cursor: 'pointer' });
        const article = media.closest('article');
        const candidate = article?.querySelector('a[href*="/status/"]')?.href || `https://x.com/${postInfo(article).author}/status/${postInfo(article).id}`;
        const permalink = candidate.match(/^https?:\/\/(?:x\.com|twitter\.com)\/[^/]+\/status\/\d+/)?.[0] || candidate;
        external.href = `https://twitter.luopo.org/?url=${encodeURIComponent(permalink)}`;
        host.style.display = 'flex';
        host.style.gap = '2px';
        host.append(external);
      }
      button.onclick = async (event) => {
        event.preventDefault(); event.stopPropagation();
        if (button.classList.contains('loading')) return;
        let rootPromise;
        try { rootPromise = chooseDownloadRootFromGesture(); }
        catch (error) { showDownloadError(new Error(`無法選擇下載資料夾：${error.message}`)); return; }
        setButtonState(button, 'loading');
        const article = media.closest('article');
        let url = isImage ? originalImage(media) : directVideoUrl(media);
        let videoData = { url, postId: '' };
        const info = isImage ? postInfoForImage(media) : postInfo(article);
        videoData.postId = info.id;
        videoData.type = url && /\/tweet_video\//i.test(url) ? 'animated_gif' : 'video';
        videoData.duration = Number.isFinite(media.duration) ? media.duration : null;
        if (!isImage && !url) {
          try { videoData = await videoUrlFromPost(info.id); url = videoData.url; }
          catch (e) { setButtonState(button, 'failed'); showDownloadError(e); setTimeout(() => setButtonState(button, 'download'), 3000); return; }
        }
        if (!url) { setButtonState(button, 'failed'); setTimeout(() => setButtonState(button, 'download'), 2500); return; }
        const filename = isImage
          ? makeName(media, url)
          : batchName(info.author, info.timestamp, 'video', 1, 'mp4', info.tags);
        try {
          const rootHandle = await rootPromise;
          const item = isImage
            ? { kind: 'image', url, name: filename, postId: info.id, article }
            : { ...videoData, kind: 'video', url, postId: info.id, article, name: filename };
          await downloadedItemsReady;
          let items = [item];
          if (isImage && (isProfileMediaRoute() || isPhotoViewerRoute())) {
            items = photoItemsForPost(article, info, item);
            try {
              const photoUrls = await photoUrlsFromPost(info.id);
              if (photoUrls.length) {
                items = photoUrls.map((photoUrl, index) => ({
                  kind: 'image', url: photoUrl, postId: info.id, article,
                  name: batchName(info.author, info.timestamp, 'image', index + 1, imageExtension(photoUrl), info.tags),
                }));
              }
            } catch (error) {
              console.warn('無法取得貼文照片清單，改下載目前可見的照片。', error);
            }
          }
          let pendingItems = items.filter((entry) => !isDownloaded(entry));
          if (!pendingItems.length) {
            if (!await confirmRedownload(items.length)) { setButtonState(button, 'download'); return; }
            pendingItems = items;
          }
          for (const entry of pendingItems) await downloadWithProgress(entry, rootHandle, true);
          setButtonState(button, 'completed');
          setTimeout(() => setButtonState(button, 'download'), 2000);
        } catch (e) {
          setButtonState(button, 'failed');
          showDownloadError(e);
          setTimeout(() => setButtonState(button, 'download'), 3000);
        }
      };
      host.append(button);
      document.body.append(host);
      imageButtonHosts.set(media, host);
      mountedImageButtons.add({ img: media, host });
    }
    for (const record of [...mountedImageButtons]) {
      const { img: media, host } = record;
      if (!media.isConnected) { host.remove(); imageButtonHosts.delete(media); mountedImageButtons.delete(record); continue; }
      const button = host.querySelector('button');
      const isAlreadyDownloaded = downloadedItems.has(host.dataset.downloadKey);
      host.style.opacity = isAlreadyDownloaded ? '0.35' : '1';
      host.style.transition = 'opacity 150ms ease';
      if (button) button.title = isAlreadyDownloaded
        ? '已下載（仍可重新下載）'
        : media.tagName === 'IMG' && (isProfileMediaRoute() || isPhotoViewerRoute())
          ? '下載此貼文全部照片'
          : media.tagName === 'IMG' ? '下載圖片' : '下載影片';
      if (button) button.setAttribute('aria-label', button.title);
      const r = media.getBoundingClientRect();
      const card = media.closest('article, [data-testid="cellInnerDiv"]')?.getBoundingClientRect();
      const width = media.tagName === 'VIDEO' ? 46 : 22;
      const height = 22;
      const visible = r.width >= width + 4 && r.height >= height + 4 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
      const minX = Math.max(0, r.left + 2, card?.left ?? 0);
      const maxX = Math.min(innerWidth - width, r.right - width - 2, (card?.right ?? innerWidth) - width);
      const minY = Math.max(0, r.top + 2, card?.top ?? 0);
      const maxY = Math.min(innerHeight - height, r.bottom - height - 2, (card?.bottom ?? innerHeight) - height);
      const left = Math.max(minX, Math.min(maxX, r.right - width - 2));
      const top = Math.max(minY, Math.min(maxY, r.top + 2));
      Object.assign(host.style, { position: 'fixed', left: `${left}px`, top: `${top}px`, zIndex: '2147483647', display: !viewerOpen && visible && maxX >= minX && maxY >= minY ? 'flex' : 'none', pointerEvents: 'auto', gap: '2px' });
    }
  }

  function refresh() { installCaffeineTheme(); installActionButtonStyle(); captureHistoryArticles(); cleanXNavigation(); mountPerImageButtons(); mountTweetActionButtons(); }
  downloadedItemsReady = restoreDownloadedItems();
  restoreDownloadRoot();
  registerDownloadLocationCommand();
  refresh();
  let refreshTimer = null;
  const scheduleRefresh = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { refreshTimer = null; refresh(); }, 120);
  };
  new MutationObserver(scheduleRefresh).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('popstate', scheduleRefresh);
  let framePending = false;
  const schedulePositionRefresh = () => {
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(() => { framePending = false; mountPerImageButtons(); });
  };
  document.addEventListener('scroll', schedulePositionRefresh, { passive: true, capture: true });
  window.addEventListener('resize', schedulePositionRefresh, { passive: true });
})();
