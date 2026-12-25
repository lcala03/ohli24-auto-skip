// 탭별 현재 조회된 스킵 구간 캐시 (iframe이 늦게 로드되어도 바로 받아갈 수 있도록 보관)
const tabSkipDataMap = new Map();

// ============================================================================
// 1. 한국어 애니 제목 -> MAL ID 변환 (Wikidata -> 한국어 위키백과 -> AniList)
// ============================================================================
async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function queryAniListMalId(searchTitle) {
  if (!searchTitle || !searchTitle.trim()) return null;

  const query = `
    query ($search: String) {
      Media(search: $search, type: ANIME) {
        idMal
        title { romaji english native }
      }
    }
  `;

  try {
    const data = await fetchJson('https://graphql.anilist.co', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ query, variables: { search: searchTitle.trim() } }),
    });
    return data?.data?.Media?.idMal || null;
  } catch (_) {
    return null;
  }
}

async function resolveViaWikidata(koreanTitle) {
  try {
    const searchUrl =
      `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(koreanTitle)}` +
      '&language=ko&format=json&limit=5&origin=*';
    const searchData = await fetchJson(searchUrl);
    const items = searchData?.search || [];
    if (items.length === 0) return null;

    const ids = items.map((item) => item.id).join('|');
    const entityUrl =
      `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(ids)}` +
      '&props=claims|labels&languages=ja|en|ko&format=json&origin=*';
    const entityData = await fetchJson(entityUrl);
    const entities = entityData?.entities || {};

    // 1순위: Wikidata에 MyAnimeList ID(P4086)가 직접 등록된 경우
    for (const item of items) {
      const entity = entities[item.id];
      const malClaim = entity?.claims?.P4086?.[0]?.mainsnak?.datavalue?.value;
      if (malClaim) {
        const malId = Number(malClaim);
        if (Number.isFinite(malId) && malId > 0) return malId;
      }
    }

    // 2순위: 일본어 또는 영어 제목을 얻어서 AniList에서 MAL ID 조회
    for (const item of items) {
      const entity = entities[item.id];
      const jaTitle = entity?.labels?.ja?.value;
      const enTitle = entity?.labels?.en?.value;
      if (jaTitle) {
        const malId = await queryAniListMalId(jaTitle);
        if (malId) return malId;
      }
      if (enTitle) {
        const malId = await queryAniListMalId(enTitle);
        if (malId) return malId;
      }
    }
  } catch (_) {
    // ignore
  }
  return null;
}

async function resolveViaKoWikipedia(koreanTitle) {
  try {
    const searchUrl =
      `https://ko.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(koreanTitle)}` +
      '&format=json&srlimit=3&origin=*';
    const searchData = await fetchJson(searchUrl);
    const results = searchData?.query?.search || [];
    if (results.length === 0) return null;

    const pageTitle = results[0].title;
    const langUrl =
      `https://ko.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(pageTitle)}` +
      '&prop=langlinks&lllimit=50&format=json&origin=*';
    const langData = await fetchJson(langUrl);
    const pages = langData?.query?.pages || {};
    const firstPage = Object.values(pages)[0];
    const langlinks = firstPage?.langlinks || [];

    const jaLink = langlinks.find((l) => l.lang === 'ja');
    if (jaLink?.['*']) {
      const malId = await queryAniListMalId(jaLink['*']);
      if (malId) return malId;
    }

    const enLink = langlinks.find((l) => l.lang === 'en');
    if (enLink?.['*']) {
      const malId = await queryAniListMalId(enLink['*']);
      if (malId) return malId;
    }
  } catch (_) {
    // ignore
  }
  return null;
}

function cleanTitleForSearch(rawTitle) {
  return rawTitle
    .replace(/\(?\d+기\)?/g, '')
    .replace(/시즌\s*\d+/g, '')
    .replace(/자막|더빙|다시보기|완결|무삭제|OVA|극장판/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function resolveMalId(koreanTitle) {
  const normalized = koreanTitle.trim();
  const cacheKey = `malId::${normalized}`;

  // 로컬 캐시 확인 (같은 작품 정주행 시 재검색 방지)
  const cached = await chrome.storage.local.get(cacheKey);
  if (cached[cacheKey]) {
    return cached[cacheKey];
  }

  const cleaned = cleanTitleForSearch(normalized);
  const candidates = cleaned && cleaned !== normalized ? [normalized, cleaned] : [normalized];

  let malId = null;
  for (const title of candidates) {
    malId =
      (await resolveViaWikidata(title)) ||
      (await resolveViaKoWikipedia(title)) ||
      (await queryAniListMalId(title));
    if (malId) break;
  }

  if (malId) {
    await chrome.storage.local.set({ [cacheKey]: malId });
  }
  return malId;
}

// ============================================================================
// 2. AniSkip API로 화별 정확한 OP / ED 타임스탬프 조회
// ============================================================================
async function fetchAniSkipIntervals(malId, episode) {
  const url =
    `https://api.aniskip.com/v2/skip-times/${malId}/${episode}` +
    '?types[]=op&types[]=ed&types[]=mixed-op&types[]=mixed-ed&episodeLength=0';

  try {
    const data = await fetchJson(url);
    if (!data?.found || !Array.isArray(data.results)) {
      return { op: null, ed: null };
    }

    let op = null;
    let ed = null;

    for (const item of data.results) {
      if (!item?.interval) continue;
      if ((item.skipType === 'op' || item.skipType === 'mixed-op') && !op) {
        op = {
          startTime: Number(item.interval.startTime),
          endTime: Number(item.interval.endTime),
        };
      }
      if ((item.skipType === 'ed' || item.skipType === 'mixed-ed') && !ed) {
        ed = {
          startTime: Number(item.interval.startTime),
          endTime: Number(item.interval.endTime),
        };
      }
    }

    return { op, ed };
  } catch (_) {
    return { op: null, ed: null };
  }
}

async function lookupEpisodeSkipData(title, episode) {
  const result = {
    title,
    episode,
    malId: null,
    op: null,
    ed: null,
    status: 'not_found',
  };

  if (!title || !episode) return result;

  const malId = await resolveMalId(title);
  if (!malId) {
    result.status = 'title_not_matched';
    return result;
  }

  result.malId = malId;
  const intervals = await fetchAniSkipIntervals(malId, episode);
  result.op = intervals.op;
  result.ed = intervals.ed;
  result.status = intervals.op || intervals.ed ? 'found' : 'no_timestamps';
  return result;
}

// ============================================================================
// 3. 메시지 라우팅 (프레임 중계 + AniSkip 조회 + 팝업 상태 조회)
// ============================================================================
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // 1) iframe <-> 부모 프레임 메시지 중계
  if (message?.type === 'RELAY_TO_TAB' && sender.tab?.id) {
    chrome.tabs.sendMessage(sender.tab.id, message.payload).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  // 2) 최상위 ohli24 페이지에서 애니 제목/화수 전달 -> AniSkip DB 조회 후 탭 전체에 브로드캐스트
  if (message?.type === 'FETCH_SKIP_TIMES' && sender.tab?.id) {
    const tabId = sender.tab.id;
    lookupEpisodeSkipData(message.title, message.episode)
      .then((skipData) => {
        tabSkipDataMap.set(tabId, skipData);
        chrome.tabs.sendMessage(tabId, { type: 'SKIP_TIMES_READY', data: skipData }).catch(() => {});
        sendResponse({ ok: true, data: skipData });
      })
      .catch(() => {
        sendResponse({ ok: false });
      });
    return true; // 비동기 응답
  }

  // 3) iframe 또는 팝업에서 현재 탭의 AniSkip 조회 결과 요청
  if (message?.type === 'GET_TAB_SKIP_TIMES') {
    const tabId = message.tabId || sender.tab?.id;
    sendResponse({ data: tabId ? tabSkipDataMap.get(tabId) || null : null });
    return false;
  }

  // 4) 크롬 창 전체화면 진입/해제 (웹 Fullscreen API와 달리 사용자 클릭 없이 자동 실행 가능)
  if (message?.type === 'SET_WINDOW_FULLSCREEN' && sender.tab?.windowId) {
    const nextState = message.fullscreen ? 'fullscreen' : 'normal';
    chrome.windows
      .update(sender.tab.windowId, { state: nextState })
      .then(() => sendResponse({ ok: true, state: nextState }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabSkipDataMap.delete(tabId);
});
