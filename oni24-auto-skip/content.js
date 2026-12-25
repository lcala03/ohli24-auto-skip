(() => {
  'use strict';

  // ============================================================================
  // [대상 사이트 판별] ohli24.net(a101.ohli24.net 등) 및 내부 플레이어 iframe에서만 동작
  // ============================================================================
  const TARGET_HOST_PATTERN = /(^|\.)ohli24\./i;
  const IS_TOP_FRAME = window.top === window.self;

  function isTargetSite() {
    if (TARGET_HOST_PATTERN.test(location.hostname)) return true;

    if (!IS_TOP_FRAME) {
      try {
        if (location.ancestorOrigins && location.ancestorOrigins.length > 0) {
          for (const origin of location.ancestorOrigins) {
            if (TARGET_HOST_PATTERN.test(new URL(origin).hostname)) return true;
          }
        }
      } catch (_) {
        // ignore
      }

      try {
        if (document.referrer && TARGET_HOST_PATTERN.test(new URL(document.referrer).hostname)) {
          return true;
        }
      } catch (_) {
        // ignore
      }
    }

    return false;
  }

  if (!isTargetSite()) return;

  // ============================================================================
  // [ohli24.net 선택자 및 동작 상수]
  // ============================================================================
  const SELECTORS = {
    nextEpisodeBtn: '.btn-warp a:has(i.layui-icon-right)',
    video: 'video',
    playBtn: '.vjs-big-play-button, .plyr__control--overlaid, .jw-display-icon-display, .art-state, button[aria-label="Play"], button[title="Play"]',
    openingSkipBtn: '',
    endingSkipBtn: '',
  };

  const CONFIG = {
    CLICK_COOLDOWN_MS: 3000,
    COUNTDOWN_SECONDS: 3,
    MIN_ENDED_DURATION_SEC: 60,
    MIN_ENDING_DURATION_SEC: 300,
    POST_CREDITS_THRESHOLD_SEC: 20, // 엔딩 끝 이후 20초 이상 남았으면 쿠키영상으로 보고 끝으로만 점프
    POLL_INTERVAL_MS: 1000,
    HUD_HIDE_DELAY_MS: 2800,
  };

  // 기본 설정값: AniSkip DB로 정확한 오프닝 구간을 찾을 때만 자동 스킵하므로 기본 ON이어도 도입부 안전!
  const DEFAULT_SETTINGS = {
    autoSkipOpening: true,
    autoSkipEnding: true,
    autoNextEpisode: true,
    autoPlayNext: true,
    autoFullscreenNext: true,      // 다음 화 자동 이동 시 자동으로 전체화면 유지/전환
    useCountdown: true,
    showPlayerOverlay: true,
    openingSkipSeconds: 90,        // DB 미등록 시 [S] 키 / 수동 버튼 스킵 길이
    endingSkipSeconds: 90,         // DB 미등록 시 엔딩 스킵 기준(종료 전 남은 시간)
  };

  // ============================================================================
  // 내부 상태 관리
  // ============================================================================
  let settings = { ...DEFAULT_SETTINGS };
  let skipData = null;             // AniSkip DB에서 받아온 { title, episode, op, ed, status }

  const lastClickAt = {
    opening: 0,
    ending: 0,
    next: 0,
  };

  let isNextEpisodeScheduled = false;
  let isSeamlessFullscreen = false;
  let countdownTimerId = null;
  let toastTimerId = null;
  let hudHideTimerId = null;
  let lastVideoKey = '';
  let hasSkippedOpening = false;
  let hasSkippedEnding = false;
  let hasAttemptedAutoPlay = false;
  let lastSkipOriginTime = null;
  const boundVideos = new WeakSet();

  // ============================================================================
  // 유틸리티 함수
  // ============================================================================
  function log(...args) {
    console.log('[OH니 24 스킵]', ...args);
  }

  function formatTime(sec) {
    const total = Math.max(0, Math.floor(sec));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      parseFloat(style.opacity) === 0 ||
      style.pointerEvents === 'none'
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findVisibleElement(selector) {
    if (!selector || !selector.trim()) return null;
    try {
      const candidates = document.querySelectorAll(selector);
      for (const el of candidates) {
        if (isElementVisible(el)) return el;
      }
    } catch (err) {
      console.warn('[OH니 24 스킵] 잘못된 CSS 선택자:', selector, err);
    }
    return null;
  }

  function findAnyElement(selector) {
    if (!selector || !selector.trim()) return null;
    try {
      return document.querySelector(selector);
    } catch (err) {
      console.warn('[OH니 24 스킵] 잘못된 CSS 선택자:', selector, err);
      return null;
    }
  }

  function findNextEpisodeLink() {
    const bySelector = findAnyElement(SELECTORS.nextEpisodeBtn);
    if (bySelector) return bySelector;

    const links = document.querySelectorAll('.btn-warp a');
    for (const link of links) {
      if (link.textContent && link.textContent.replace(/\s+/g, '').includes('다음화')) {
        return link;
      }
    }
    return null;
  }

  function safeClick(el, type) {
    const now = Date.now();
    if (now - lastClickAt[type] < CONFIG.CLICK_COOLDOWN_MS) {
      return false;
    }
    lastClickAt[type] = now;
    el.click();
    log(`${type} 버튼 클릭 완료`, el);
    return true;
  }

  async function exitFullscreenIfActive() {
    if (document.fullscreenElement && document.exitFullscreen) {
      try {
        await document.exitFullscreen();
        log('전체화면 자동 해제 완료');
      } catch (_) {
        // ignore
      }
    }
  }

  function getOverlayHost() {
    return document.fullscreenElement || document.body;
  }

  function showToast(message, { showUndo = false } = {}) {
    const existing = document.getElementById('oni24-toast');
    if (existing) existing.remove();
    if (toastTimerId) clearTimeout(toastTimerId);

    const toast = document.createElement('div');
    toast.id = 'oni24-toast';
    toast.style.cssText = [
      'position: fixed',
      'top: 24px',
      'left: 50%',
      'transform: translateX(-50%)',
      'z-index: 2147483647',
      'background: rgba(17, 24, 39, 0.94)',
      'color: #ffffff',
      'padding: 8px 14px',
      'border-radius: 999px',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      'font-size: 13px',
      'font-weight: 600',
      'box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45)',
      'border: 1px solid rgba(255, 255, 255, 0.16)',
      'display: flex',
      'align-items: center',
      'gap: 10px',
    ].join(';');

    const textSpan = document.createElement('span');
    textSpan.textContent = message;
    toast.appendChild(textSpan);

    if (showUndo && lastSkipOriginTime !== null) {
      const undoBtn = document.createElement('button');
      undoBtn.textContent = '되돌리기 [Z]';
      undoBtn.style.cssText = [
        'background: rgba(99, 102, 241, 0.9)',
        'color: #ffffff',
        'border: none',
        'border-radius: 999px',
        'padding: 3px 10px',
        'font-size: 11px',
        'font-weight: 600',
        'cursor: pointer',
      ].join(';');
      undoBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        undoLastSkip();
      });
      toast.appendChild(undoBtn);
    }

    getOverlayHost().appendChild(toast);
    toastTimerId = setTimeout(() => {
      toast.remove();
    }, showUndo ? 4000 : 2200);
  }

  // ============================================================================
  // 0. [최상위 페이지] 애니 제목 및 화수 파싱 -> background.js에 AniSkip 조회 요청
  // ============================================================================
  function parseAnimeInfoFromPage() {
    const rawTitle = (document.title || '').trim();
    // 예: "여기는 내게 맡기고 먼저 가라고 말한 지 10년이 지났더니 전설이 되어 있었다 6화 자막 다시보기"
    const match = rawTitle.match(/^(.+?)\s*(\d+)\s*화/);
    if (match) {
      return {
        title: match[1].trim(),
        episode: Number(match[2]),
      };
    }

    // URL 디코딩 보조 파싱 (예: /59179/제목-6화.html)
    try {
      const decodedPath = decodeURIComponent(location.pathname);
      const pathMatch = decodedPath.match(/\/\d+\/(.+?)-(\d+)화/);
      if (pathMatch) {
        return {
          title: pathMatch[1].replace(/-/g, ' ').trim(),
          episode: Number(pathMatch[2]),
        };
      }
    } catch (_) {
      // ignore
    }

    return null;
  }

  function requestSkipTimesFromTopFrame() {
    if (!IS_TOP_FRAME) return;
    const info = parseAnimeInfoFromPage();
    if (!info) return;

    log(`애니 인식: "${info.title}" ${info.episode}화 -> AniSkip DB 조회 중...`);
    chrome.runtime.sendMessage(
      { type: 'FETCH_SKIP_TIMES', title: info.title, episode: info.episode },
      (res) => {
        if (chrome.runtime.lastError) return;
        if (res?.data) {
          skipData = res.data;
          log('AniSkip 조회 결과:', skipData);
        }
      }
    );
  }

  function pullSkipTimesInIframe() {
    if (IS_TOP_FRAME) return;
    chrome.runtime.sendMessage({ type: 'GET_TAB_SKIP_TIMES' }, (res) => {
      if (chrome.runtime.lastError) return;
      if (res?.data) {
        skipData = res.data;
        log('iframe에서 AniSkip 데이터 수신:', skipData);
      }
    });
  }

  // ============================================================================
  // 1. 영상 위 원클릭 플로팅 버튼
  // ============================================================================
  function removePlayerHud() {
    const existing = document.getElementById('oni24-player-hud');
    if (existing) existing.remove();
  }

  function ensurePlayerHud() {
    if (IS_TOP_FRAME) return;
    if (!settings.showPlayerOverlay) {
      removePlayerHud();
      return;
    }

    const host = getOverlayHost();
    let hud = document.getElementById('oni24-player-hud');
    if (hud && hud.parentElement !== host) {
      host.appendChild(hud);
      return;
    }
    if (hud) {
      const skipBtn = hud.querySelector('[data-oni24="skip"]');
      if (skipBtn) skipBtn.textContent = `⏩ 오프닝 스킵 (+${settings.openingSkipSeconds}초) [S]`;
      return;
    }

    hud = document.createElement('div');
    hud.id = 'oni24-player-hud';
    hud.style.cssText = [
      'position: fixed',
      'right: 20px',
      'bottom: 72px',
      'z-index: 2147483646',
      'display: flex',
      'gap: 8px',
      'opacity: 0',
      'transition: opacity 0.2s ease',
      'pointer-events: none',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    ].join(';');

    const btnStyle = [
      'background: rgba(17, 24, 39, 0.86)',
      'color: #f9fafb',
      'border: 1px solid rgba(255, 255, 255, 0.22)',
      'border-radius: 8px',
      'padding: 8px 12px',
      'font-size: 12px',
      'font-weight: 600',
      'cursor: pointer',
      'backdrop-filter: blur(6px)',
      'pointer-events: auto',
    ].join(';');

    const skipBtn = document.createElement('button');
    skipBtn.dataset.oni24 = 'skip';
    skipBtn.textContent = `⏩ 오프닝 스킵 (+${settings.openingSkipSeconds}초) [S]`;
    skipBtn.style.cssText = btnStyle;
    skipBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      skipVideoBySeconds(settings.openingSkipSeconds, '화면 버튼');
    });

    const nextBtn = document.createElement('button');
    nextBtn.dataset.oni24 = 'next';
    nextBtn.textContent = '⏭ 다음화 [N]';
    nextBtn.style.cssText = btnStyle;
    nextBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      executeNextEpisode();
    });

    const fsBtn = document.createElement('button');
    fsBtn.dataset.oni24 = 'fullscreen';
    fsBtn.textContent = '⛶ 전체화면 [F]';
    fsBtn.style.cssText = btnStyle;
    fsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSeamlessFullscreen();
    });

    hud.append(skipBtn, nextBtn, fsBtn);
    host.appendChild(hud);
  }

  function revealPlayerHudTemporarily() {
    if (IS_TOP_FRAME || !settings.showPlayerOverlay) return;
    ensurePlayerHud();
    const hud = document.getElementById('oni24-player-hud');
    if (!hud) return;

    hud.style.opacity = '1';
    if (hudHideTimerId) clearTimeout(hudHideTimerId);
    hudHideTimerId = setTimeout(() => {
      const current = document.getElementById('oni24-player-hud');
      if (current) current.style.opacity = '0';
    }, CONFIG.HUD_HIDE_DELAY_MS);
  }

  // ============================================================================
  // 2. 자동 재생
  // ============================================================================
  function attemptAutoPlay(video) {
    if (!settings.autoPlayNext || hasAttemptedAutoPlay) return;
    hasAttemptedAutoPlay = true;

    const tryPlay = () => {
      if (!video.paused) return;
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          const playBtn = findVisibleElement(SELECTORS.playBtn);
          if (playBtn) playBtn.click();
        });
      }
    };

    tryPlay();
    setTimeout(tryPlay, 800);
  }

  // ============================================================================
  // 3. AniSkip DB 기반 정확한 오프닝 / 엔딩 자동 스킵 + 수동 스킵 / 되돌리기
  // ============================================================================
  function checkAndClickSkipButtons() {
    if (settings.autoSkipOpening && SELECTORS.openingSkipBtn) {
      const opBtn = findVisibleElement(SELECTORS.openingSkipBtn);
      if (opBtn) {
        hasSkippedOpening = true;
        safeClick(opBtn, 'opening');
      }
    }

    if (settings.autoSkipEnding && SELECTORS.endingSkipBtn) {
      const edBtn = findVisibleElement(SELECTORS.endingSkipBtn);
      if (edBtn) {
        hasSkippedEnding = true;
        safeClick(edBtn, 'ending');
      }
    }
  }

  function resetVideoFlagsIfNeeded(video) {
    const currentKey = `${location.href}::${video.currentSrc || video.src || ''}`;
    if (currentKey !== lastVideoKey) {
      lastVideoKey = currentKey;
      hasSkippedOpening = false;
      hasSkippedEnding = false;
      hasAttemptedAutoPlay = false;
      isNextEpisodeScheduled = false;
      lastSkipOriginTime = null;
    }
  }

  function skipVideoBySeconds(seconds, reason = '수동') {
    if (IS_TOP_FRAME) return false;

    const video = findAnyElement(SELECTORS.video);
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
      return false;
    }

    const skipSec = Math.max(1, Number(seconds) || 90);
    lastSkipOriginTime = video.currentTime;
    const targetTime = Math.min(video.currentTime + skipSec, Math.max(0, video.duration - 1));
    video.currentTime = targetTime;
    showToast(`⏩ +${skipSec}초 오프닝 스킵`, { showUndo: true });
    log(`${reason} 오프닝 스킵 실행: +${skipSec}초 -> ${targetTime.toFixed(1)}초`);
    return true;
  }

  function undoLastSkip() {
    if (IS_TOP_FRAME || lastSkipOriginTime === null) return false;

    const video = findAnyElement(SELECTORS.video);
    if (!video) return false;

    video.currentTime = Math.max(0, lastSkipOriginTime);
    lastSkipOriginTime = null;
    showToast('⏪ 스킵 이전 위치로 되돌렸습니다');
    return true;
  }

  function handleSmartSkips(video) {
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;

    resetVideoFlagsIfNeeded(video);

    const now = video.currentTime;

    // 1) 오프닝 자동 스킵: AniSkip DB에 정확한 구간이 있을 때만 자동 실행 (도입부 보호!)
    if (settings.autoSkipOpening && !hasSkippedOpening && skipData?.op) {
      const { startTime, endTime } = skipData.op;
      if (now >= startTime && now < endTime - 2) {
        hasSkippedOpening = true;
        lastSkipOriginTime = now;
        video.currentTime = Math.min(endTime, Math.max(0, video.duration - 1));
        showToast(
          `⏩ 오프닝 자동 스킵 (${formatTime(startTime)} → ${formatTime(endTime)})`,
          { showUndo: true }
        );
        log(`AniSkip 오프닝 자동 스킵: ${startTime}s -> ${endTime}s`);
        return;
      }
    }

    // 2) 엔딩 자동 스킵
    if (settings.autoSkipEnding && !hasSkippedEnding) {
      // 2-A) AniSkip DB에 정확한 엔딩 구간이 있는 경우 (쿠키영상 보존!)
      if (skipData?.ed) {
        const { startTime, endTime } = skipData.ed;
        if (now >= startTime && now < endTime - 2) {
          hasSkippedEnding = true;
          lastSkipOriginTime = now;

          const remainingAfterEd = video.duration - endTime;
          if (remainingAfterEd > CONFIG.POST_CREDITS_THRESHOLD_SEC) {
            // 엔딩 뒤에 쿠키영상/예고편이 있으면 엔딩 끝으로만 점프
            video.currentTime = endTime;
            showToast(
              `⏩ 엔딩 자동 스킵 (${formatTime(startTime)} → ${formatTime(endTime)})`,
              { showUndo: true }
            );
            log(`AniSkip 엔딩 스킵 (쿠키영상 보존): ${startTime}s -> ${endTime}s`);
          } else if (settings.autoNextEpisode) {
            startNextEpisodeFlow();
          } else {
            video.currentTime = Math.min(endTime, Math.max(0, video.duration - 0.5));
          }
          return;
        }
      } else {
        // 2-B) DB에 엔딩 정보가 없는 경우: 종료 전 N초(기본 90초) 기준으로 스킵
        const remaining = video.duration - now;
        const endingSec = Math.max(5, Number(settings.endingSkipSeconds) || 90);
        if (
          video.duration >= CONFIG.MIN_ENDING_DURATION_SEC &&
          remaining > 1 &&
          remaining <= endingSec
        ) {
          hasSkippedEnding = true;
          log(`엔딩 구간 감지 (남은 시간 ${remaining.toFixed(1)}초 <= ${endingSec}초)`);
          if (settings.autoNextEpisode) {
            startNextEpisodeFlow();
          } else {
            video.currentTime = Math.max(0, video.duration - 0.5);
          }
        }
      }
    }
  }

  // ============================================================================
  // 4. 심리스 전체화면 (페이지 이동 후에도 클릭 없이 자동 전체화면 유지)
  // ============================================================================
  function ensureSeamlessFsStyle() {
    if (!IS_TOP_FRAME || document.getElementById('oni24-seamless-fs-style')) return;
    const style = document.createElement('style');
    style.id = 'oni24-seamless-fs-style';
    style.textContent = `
      html.oni24-seamless-fs,
      html.oni24-seamless-fs body {
        overflow: hidden !important;
        background: #000000 !important;
      }
      html.oni24-seamless-fs iframe#video,
      html.oni24-seamless-fs .play-box iframe {
        position: fixed !important;
        top: 0 !important;
        left: 0 !important;
        width: 100vw !important;
        height: 100vh !important;
        max-width: none !important;
        max-height: none !important;
        z-index: 2147483647 !important;
        border: none !important;
        margin: 0 !important;
        padding: 0 !important;
        background: #000000 !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function applySeamlessFullscreenInTopFrame(enable) {
    if (!IS_TOP_FRAME) return;
    ensureSeamlessFsStyle();
    isSeamlessFullscreen = Boolean(enable);

    if (isSeamlessFullscreen) {
      document.documentElement.classList.add('oni24-seamless-fs');
      chrome.runtime.sendMessage({ type: 'SET_WINDOW_FULLSCREEN', fullscreen: true }).catch(() => {});
      log('자동 전체화면 활성화 (ESC 또는 F 키로 해제)');
    } else {
      document.documentElement.classList.remove('oni24-seamless-fs');
      chrome.runtime.sendMessage({ type: 'SET_WINDOW_FULLSCREEN', fullscreen: false }).catch(() => {});
      log('전체화면 해제');
    }
  }

  function toggleSeamlessFullscreen(forceState) {
    if (IS_TOP_FRAME) {
      const next = typeof forceState === 'boolean' ? forceState : !isSeamlessFullscreen;
      applySeamlessFullscreenInTopFrame(next);
    } else {
      if (document.fullscreenElement && forceState === false) {
        exitFullscreenIfActive();
      }
      chrome.runtime.sendMessage({
        type: 'RELAY_TO_TAB',
        payload: {
          type: 'SET_SEAMLESS_FULLSCREEN',
          enable: typeof forceState === 'boolean' ? forceState : 'toggle',
        },
      }).catch(() => {});
    }
  }

  function restoreAutoFullscreenIfPending() {
    if (!IS_TOP_FRAME) return;
    chrome.storage.local.get(['autoFsUntil'], (data) => {
      if (!settings.autoFullscreenNext) return;
      const until = Number(data?.autoFsUntil || 0);
      if (until > Date.now() && document.querySelector('iframe#video, .play-box iframe')) {
        chrome.storage.local.remove('autoFsUntil');
        applySeamlessFullscreenInTopFrame(true);
      }
    });
  }

  // ============================================================================
  // 5. 다음 화 자동 이동
  // ============================================================================
  function removeCountdownOverlay() {
    const existing = document.getElementById('oni24-next-ep-overlay');
    if (existing) existing.remove();
    if (countdownTimerId) {
      clearInterval(countdownTimerId);
      countdownTimerId = null;
    }
  }

  async function clickNextEpisodeInTopFrame() {
    if (settings.autoFullscreenNext) {
      // 다음 화 페이지 로드 시 자동으로 전체화면 유지/전환되도록 30초간 플래그 저장
      await chrome.storage.local.set({ autoFsUntil: Date.now() + 30000 });
    }

    await exitFullscreenIfActive();

    const nextLink = findNextEpisodeLink();
    if (!nextLink) {
      log('다음화 버튼이 없습니다. (마지막 화일 수 있습니다)');
      isNextEpisodeScheduled = false;
      return false;
    }

    const clicked = safeClick(nextLink, 'next');
    if (clicked && nextLink.tagName === 'A' && nextLink.href) {
      setTimeout(() => {
        if (location.href !== nextLink.href) {
          window.location.href = nextLink.href;
        }
      }, 300);
    }

    setTimeout(() => {
      isNextEpisodeScheduled = false;
    }, CONFIG.CLICK_COOLDOWN_MS);
    return true;
  }

  async function executeNextEpisode() {
    removeCountdownOverlay();
    if (settings.autoFullscreenNext) {
      await chrome.storage.local.set({ autoFsUntil: Date.now() + 30000 });
    }
    await exitFullscreenIfActive();

    if (IS_TOP_FRAME) {
      await clickNextEpisodeInTopFrame();
      return;
    }

    chrome.runtime.sendMessage({
      type: 'RELAY_TO_TAB',
      payload: { type: 'EXECUTE_NEXT_EPISODE' },
    }).catch(() => {});

    setTimeout(() => {
      isNextEpisodeScheduled = false;
    }, CONFIG.CLICK_COOLDOWN_MS);
  }

  function showCountdownOverlay() {
    removeCountdownOverlay();

    let remaining = CONFIG.COUNTDOWN_SECONDS;

    const overlay = document.createElement('div');
    overlay.id = 'oni24-next-ep-overlay';
    overlay.style.cssText = [
      'position: fixed',
      'right: 24px',
      'bottom: 24px',
      'z-index: 2147483647',
      'background: rgba(17, 24, 39, 0.94)',
      'color: #f9fafb',
      'padding: 14px 18px',
      'border-radius: 12px',
      'box-shadow: 0 10px 25px rgba(0, 0, 0, 0.45)',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      'font-size: 14px',
      'display: flex',
      'align-items: center',
      'gap: 12px',
      'border: 1px solid rgba(255, 255, 255, 0.14)',
    ].join(';');

    const textEl = document.createElement('span');
    textEl.textContent = `다음 화로 이동합니다... (${remaining}초)`;

    const nowBtn = document.createElement('button');
    nowBtn.textContent = '바로 이동';
    nowBtn.style.cssText = [
      'background: #6366f1',
      'color: #ffffff',
      'border: none',
      'border-radius: 6px',
      'padding: 6px 10px',
      'font-size: 12px',
      'font-weight: 600',
      'cursor: pointer',
    ].join(';');
    nowBtn.addEventListener('click', () => {
      executeNextEpisode();
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = '취소';
    cancelBtn.style.cssText = [
      'background: rgba(255, 255, 255, 0.12)',
      'color: #e5e7eb',
      'border: none',
      'border-radius: 6px',
      'padding: 6px 10px',
      'font-size: 12px',
      'cursor: pointer',
    ].join(';');
    cancelBtn.addEventListener('click', () => {
      removeCountdownOverlay();
      isNextEpisodeScheduled = false;
      log('사용자가 다음 화 자동 이동을 취소했습니다.');
    });

    overlay.append(textEl, nowBtn, cancelBtn);
    getOverlayHost().appendChild(overlay);

    countdownTimerId = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        executeNextEpisode();
      } else {
        textEl.textContent = `다음 화로 이동합니다... (${remaining}초)`;
      }
    }, 1000);
  }

  function startNextEpisodeFlow() {
    if (!settings.autoNextEpisode || isNextEpisodeScheduled) return;
    isNextEpisodeScheduled = true;

    if (settings.useCountdown) {
      showCountdownOverlay();
    } else {
      executeNextEpisode();
    }
  }

  // ============================================================================
  // 5. 키보드 단축키 (S: 오프닝 스킵, Z: 되돌리기, N: 다음화)
  // ============================================================================
  function setupShortcutsAndHud() {
    document.addEventListener('keydown', (e) => {
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;

      const key = e.key.toLowerCase();
      if (key === 's') {
        e.preventDefault();
        if (!IS_TOP_FRAME) {
          skipVideoBySeconds(settings.openingSkipSeconds, '단축키(S)');
        } else {
          chrome.runtime.sendMessage({
            type: 'RELAY_TO_TAB',
            payload: { type: 'MANUAL_SKIP', seconds: settings.openingSkipSeconds },
          }).catch(() => {});
        }
      } else if (key === 'z') {
        e.preventDefault();
        if (!IS_TOP_FRAME) {
          undoLastSkip();
        } else {
          chrome.runtime.sendMessage({
            type: 'RELAY_TO_TAB',
            payload: { type: 'UNDO_SKIP' },
          }).catch(() => {});
        }
      } else if (key === 'n') {
        e.preventDefault();
        executeNextEpisode();
      } else if (key === 'f') {
        e.preventDefault();
        toggleSeamlessFullscreen();
      } else if (e.key === 'Escape') {
        toggleSeamlessFullscreen(false);
      }
    });

    if (!IS_TOP_FRAME) {
      document.addEventListener('mousemove', revealPlayerHudTemporarily, { passive: true });
      document.addEventListener('fullscreenchange', () => {
        ensurePlayerHud();
        revealPlayerHudTemporarily();
      });
    }
  }

  // ============================================================================
  // 6. <video> 이벤트 바인딩 & MutationObserver 감시
  // ============================================================================
  function bindVideoEvents() {
    if (IS_TOP_FRAME) return;

    const videos = document.querySelectorAll(SELECTORS.video);
    videos.forEach((video) => {
      if (boundVideos.has(video)) return;
      boundVideos.add(video);

      ensurePlayerHud();
      if (!skipData) pullSkipTimesInIframe();

      video.addEventListener('loadeddata', () => {
        attemptAutoPlay(video);
      });

      video.addEventListener('canplay', () => {
        attemptAutoPlay(video);
      });

      video.addEventListener('ended', () => {
        if (Number.isFinite(video.duration) && video.duration < CONFIG.MIN_ENDED_DURATION_SEC) {
          return;
        }
        log('영상 재생 종료(ended) 감지');
        startNextEpisodeFlow();
      });

      video.addEventListener('timeupdate', () => {
        handleSmartSkips(video);
      });

      if (video.readyState >= 2) {
        attemptAutoPlay(video);
      }

      log('플레이어 iframe <video> 이벤트 연결 완료');
    });
  }

  function startObserver() {
    let scheduled = false;

    const observer = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        checkAndClickSkipButtons();
        bindVideoEvents();
      });
    });

    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden'],
    });

    setInterval(() => {
      checkAndClickSkipButtons();
      bindVideoEvents();
    }, CONFIG.POLL_INTERVAL_MS);
  }

  // ============================================================================
  // 7. 설정 로드 및 메시지 수신
  // ============================================================================
  function loadSettings() {
    chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
      settings = { ...DEFAULT_SETTINGS, ...stored };
      checkAndClickSkipButtons();
      bindVideoEvents();
      ensurePlayerHud();
      restoreAutoFullscreenIfPending();
    });
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync') return;
    for (const [key, { newValue }] of Object.entries(changes)) {
      settings[key] = newValue;
    }
    if (!settings.autoNextEpisode) {
      removeCountdownOverlay();
      isNextEpisodeScheduled = false;
    }
    ensurePlayerHud();
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'SKIP_TIMES_READY') {
      skipData = message.data;
      if (!IS_TOP_FRAME && skipData?.op) {
        log(`오프닝 구간 수신: ${formatTime(skipData.op.startTime)} ~ ${formatTime(skipData.op.endTime)}`);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === 'EXECUTE_NEXT_EPISODE' && IS_TOP_FRAME) {
      clickNextEpisodeInTopFrame();
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === 'MANUAL_SKIP' && !IS_TOP_FRAME) {
      const ok = skipVideoBySeconds(message.seconds ?? settings.openingSkipSeconds, '수동');
      sendResponse({ ok });
      return false;
    }

    if (message?.type === 'UNDO_SKIP' && !IS_TOP_FRAME) {
      const ok = undoLastSkip();
      sendResponse({ ok });
      return false;
    }

    if (message?.type === 'SET_SEAMLESS_FULLSCREEN' && IS_TOP_FRAME) {
      const next = message.enable === 'toggle' ? !isSeamlessFullscreen : Boolean(message.enable);
      applySeamlessFullscreenInTopFrame(next);
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // 초기화 실행
  loadSettings();
  setupShortcutsAndHud();
  startObserver();
  requestSkipTimesFromTopFrame();
  pullSkipTimesInIframe();
})();
