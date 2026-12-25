const DEFAULT_SETTINGS = {
  autoSkipOpening: true,
  autoSkipEnding: true,
  autoNextEpisode: true,
  autoPlayNext: true,
  autoFullscreenNext: true,
  useCountdown: true,
  showPlayerOverlay: true,
  openingSkipSeconds: 90,
  endingSkipSeconds: 90,
};

const elements = {
  animeInfoTitle: document.getElementById('animeInfoTitle'),
  animeSkipRange: document.getElementById('animeSkipRange'),
  autoSkipOpening: document.getElementById('autoSkipOpening'),
  autoSkipEnding: document.getElementById('autoSkipEnding'),
  autoNextEpisode: document.getElementById('autoNextEpisode'),
  autoPlayNext: document.getElementById('autoPlayNext'),
  autoFullscreenNext: document.getElementById('autoFullscreenNext'),
  useCountdown: document.getElementById('useCountdown'),
  showPlayerOverlay: document.getElementById('showPlayerOverlay'),
  openingSkipSeconds: document.getElementById('openingSkipSeconds'),
  endingSkipSeconds: document.getElementById('endingSkipSeconds'),
  manualSkipBtn: document.getElementById('manualSkipBtn'),
  statusMsg: document.getElementById('statusMsg'),
};

function formatTime(sec) {
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function showStatus(text) {
  elements.statusMsg.textContent = text;
}

function updateManualSkipLabel(seconds) {
  elements.manualSkipBtn.textContent = `지금 수동으로 오프닝 스킵 (+${seconds}초)`;
}

function clampSeconds(value, min = 5, max = 600, fallback = 90) {
  const num = Number(value);
  if (Number.isNaN(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function saveSettings() {
  const openingSec = clampSeconds(elements.openingSkipSeconds.value, 5, 600, 90);
  const endingSec = clampSeconds(elements.endingSkipSeconds.value, 5, 600, 90);

  elements.openingSkipSeconds.value = openingSec;
  elements.endingSkipSeconds.value = endingSec;
  updateManualSkipLabel(openingSec);

  const nextSettings = {
    autoSkipOpening: elements.autoSkipOpening.checked,
    autoSkipEnding: elements.autoSkipEnding.checked,
    autoNextEpisode: elements.autoNextEpisode.checked,
    autoPlayNext: elements.autoPlayNext.checked,
    autoFullscreenNext: elements.autoFullscreenNext.checked,
    useCountdown: elements.useCountdown.checked,
    showPlayerOverlay: elements.showPlayerOverlay.checked,
    openingSkipSeconds: openingSec,
    endingSkipSeconds: endingSec,
  };

  chrome.storage.sync.set(nextSettings, () => {
    showStatus('설정이 저장되었습니다.');
  });
}

function loadCurrentTabSkipStatus() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const activeTab = tabs[0];
    if (!activeTab?.id) return;

    chrome.runtime.sendMessage(
      { type: 'GET_TAB_SKIP_TIMES', tabId: activeTab.id },
      (res) => {
        if (chrome.runtime.lastError || !res?.data) {
          elements.animeInfoTitle.textContent = 'OH니 24 영상 페이지를 열어주세요';
          elements.animeSkipRange.textContent = '영상 재생 시 제목과 화수를 자동 인식합니다.';
          return;
        }

        const data = res.data;
        elements.animeInfoTitle.textContent = `${data.title} (${data.episode}화)`;

        if (data.op || data.ed) {
          const parts = [];
          if (data.op) parts.push(`OP ${formatTime(data.op.startTime)}~${formatTime(data.op.endTime)}`);
          if (data.ed) parts.push(`ED ${formatTime(data.ed.startTime)}~${formatTime(data.ed.endTime)}`);
          elements.animeSkipRange.textContent = `DB 매칭 완료: ${parts.join(' / ')}`;
        } else if (data.status === 'title_not_matched') {
          elements.animeSkipRange.textContent = 'DB에서 작품 미발견 (오프닝 시 [S] 키로 스킵)';
        } else {
          elements.animeSkipRange.textContent = '이 화의 스킵 정보 미등록 (오프닝 시 [S] 키로 스킵)';
        }
      }
    );
  });
}

// 초기 설정 불러오기
chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
  const settings = { ...DEFAULT_SETTINGS, ...stored };
  elements.autoSkipOpening.checked = settings.autoSkipOpening;
  elements.autoSkipEnding.checked = settings.autoSkipEnding;
  elements.autoNextEpisode.checked = settings.autoNextEpisode;
  elements.autoPlayNext.checked = settings.autoPlayNext;
  elements.autoFullscreenNext.checked = settings.autoFullscreenNext;
  elements.useCountdown.checked = settings.useCountdown;
  elements.showPlayerOverlay.checked = settings.showPlayerOverlay;
  elements.openingSkipSeconds.value = settings.openingSkipSeconds;
  elements.endingSkipSeconds.value = settings.endingSkipSeconds;
  updateManualSkipLabel(settings.openingSkipSeconds);
});

loadCurrentTabSkipStatus();

// 설정 변경 시 자동 저장
[
  elements.autoSkipOpening,
  elements.autoSkipEnding,
  elements.autoNextEpisode,
  elements.autoPlayNext,
  elements.autoFullscreenNext,
  elements.useCountdown,
  elements.showPlayerOverlay,
  elements.openingSkipSeconds,
  elements.endingSkipSeconds,
].forEach((el) => {
  el.addEventListener('change', saveSettings);
});

// 현재 활성 탭의 영상에 수동 스킵 명령 전송
elements.manualSkipBtn.addEventListener('click', () => {
  const seconds = clampSeconds(elements.openingSkipSeconds.value, 5, 600, 90);

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const activeTab = tabs[0];
    if (!activeTab?.id) {
      showStatus('활성 탭을 찾을 수 없습니다.');
      return;
    }

    chrome.tabs.sendMessage(
      activeTab.id,
      { type: 'MANUAL_SKIP', seconds },
      () => {
        if (chrome.runtime.lastError) {
          showStatus('OH니 24 영상 페이지를 새로고침한 뒤 다시 시도해 주세요.');
        } else {
          showStatus(`현재 영상에서 +${seconds}초 스킵을 요청했습니다.`);
        }
      }
    );
  });
});
