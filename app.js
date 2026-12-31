/* ==========================================================================
   Lexicon — Offline-First Literary Dictionary & Vocabulary Trainer
   Zero external runtime dependencies. Strictly read-only word cards.
   ========================================================================== */

(function () {
  'use strict';

  // ------------------------------------------------------------------------
  // Constants & Canonical Ordering (matching Workbook Guide)
  // ------------------------------------------------------------------------

  const STORAGE_PROGRESS_KEY = 'lexicon_progress_v1';
  const STORAGE_SETTINGS_KEY = 'lexicon_settings_v1';
  const STORAGE_CUSTOM_WORDS_KEY = 'lexicon_custom_words_v1';

  const THEMES_LIST = [
    'Emotion & Mood',
    'Character & Temperament',
    'Behaviour & Manner',
    'Speech & Expression',
    'Thought & Knowledge',
    'Morality & Virtue',
    'Truth & Deception',
    'Relationships & Society',
    'Power & Conflict',
    'Atmosphere & Setting',
    'Change & Quantity',
    'Time & Sequence',
    'Body & Energy',
    'Quality & Judgement',
  ];

  const EMOTION_FAMILIES_ORDER = [
    'Anger & Hostility',
    'Sorrow & Grief',
    'Gloom & Despair',
    'Fear & Anxiety',
    'Joy & Cheer',
    'Excitement & Zeal',
    'Calm & Contentment',
    'Tiredness & Apathy',
    'Love & Warmth',
    'Disgust & Contempt',
    'Shame & Guilt',
    'Pride & Arrogance',
    'Longing & Desire',
    'Wonder & Awe',
    'Confusion & Doubt',
    'Envy & Resentment',
  ];

  const INTENSITY_LABELS = {
    1: 'Faint',
    2: 'Mild',
    3: 'Clear',
    4: 'Intense',
    5: 'Extreme',
  };

  // Spaced repetition: days until the next review after 1, 2, 3, 4+ successful reviews
  const REVIEW_INTERVAL_DAYS = [1, 3, 7, 21];

  const VIEWS = ['dictionary', 'ladders', 'reverse', 'quiz', 'settings'];

  const DIFFICULTY_RANK = { Basic: 1, Common: 2, Advanced: 3 };

  const DEFAULT_SETTINGS = {
    theme: 'ivory',
    masteryThreshold: 3,
    ttsRate: 0.95,
    ttsVoiceURI: '',
    geminiApiKey: '',
  };

  // ------------------------------------------------------------------------
  // Global Application State
  // ------------------------------------------------------------------------

  const state = {
    baseWords: [],
    customWords: [],
    words: [],
    byId: new Map(),
    byWordLower: new Map(), // word_lower -> [entry, ...]
    themes: [],
    families: [],
    progress: {}, // id -> { streak, correct, attempts, lastSeen }
    settings: { ...DEFAULT_SETTINGS },
    pendingNewWord: null,

    activeView: 'dictionary',

    // Dictionary view state
    dictQuery: '',
    dictQuickFilter: 'all',
    dictLetter: '',
    dictFiltered: [],
    dictRenderLimit: 80,
    selectedWordId: null,
    cardIsEmpty: false,
    formIndex: null,
    lookupMode: false,
    lookupTerm: '',
    lookupEntry: null,
    dictHistory: [],

    // Modal state (from Ladders / Reverse Lookup)
    modalHistory: [],
    modalWordId: null,
    modalOpener: null,

    // Emotion Ladders state
    ladderFamily: 'Anger & Hostility',
    ladderIntensity: 0, // 0 = All, 1-5 = specific rung
    ladderEnergy: '',
    ladderDuration: '',
    ladderRegister: '',

    // Reverse Lookup state
    revLimit: 60,
    revResults: [],

    // Quiz Engine state
    quizMode: 'definition', // 'definition' | 'ladder' | 'tone-register'
    quizSession: null,

    // Audio playback state
    currentAudio: null,
  };

  // ------------------------------------------------------------------------
  // DOM Helpers
  // ------------------------------------------------------------------------

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function debounce(fn, ms) {
    let timer;
    return function (...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), ms);
    };
  }

  let toastTimer = null;
  function showToast(msg, ms = 2800) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, ms);
  }

  function shuffle(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  // ------------------------------------------------------------------------
  // Persistence (localStorage) & Mastery Helpers
  // ------------------------------------------------------------------------

  function loadStorage() {
    try {
      const rawProg = localStorage.getItem(STORAGE_PROGRESS_KEY);
      if (rawProg) state.progress = JSON.parse(rawProg) || {};
    } catch (_) {
      state.progress = {};
    }
    try {
      const rawSet = localStorage.getItem(STORAGE_SETTINGS_KEY);
      if (rawSet) {
        state.settings = { ...DEFAULT_SETTINGS, ...JSON.parse(rawSet) };
      }
    } catch (_) {
      state.settings = { ...DEFAULT_SETTINGS };
    }
    try {
      const rawCustom = localStorage.getItem(STORAGE_CUSTOM_WORDS_KEY);
      if (rawCustom) {
        const arr = JSON.parse(rawCustom);
        state.customWords = Array.isArray(arr) ? arr : [];
      }
    } catch (_) {
      state.customWords = [];
    }
  }

  function saveCustomWords() {
    try {
      localStorage.setItem(STORAGE_CUSTOM_WORDS_KEY, JSON.stringify(state.customWords));
    } catch (_) {}
  }

  // Example uses the word as a different part of speech than the entry (e.g. "a special levy" on
  // the verb Levy). Deliberately conservative: only flags clear noun/verb mix-ups.
  function isOffPosExample(text, word, pos) {
    if (pos !== 'Verb' && pos !== 'Noun') return false;
    const base = word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const uses = [...text.toLowerCase().matchAll(new RegExp(`((?:[a-z’'-]+ ){0,2})\\b(${base})\\b`, 'g'))];
    if (!uses.length) return false;
    if (pos === 'Verb' && /ing$/.test(base)) return false;
    const VERB_CUE = /(?:^| )(?:would|shall|should|could|must|cannot|not|i|you|we|they|did|didn[’']t|don[’']t) $/;
    const NOUN_CUE = /(?:^| )(?:(?:a|an|the|this|his|her|its|their|my|your|our|no|every) |an? [a-z’'-]+ )$/;
    const cue = pos === 'Verb' ? NOUN_CUE : VERB_CUE;
    const own = pos === 'Verb' ? VERB_CUE : NOUN_CUE;
    return uses.every((m) => cue.test(m[1]) && !own.test(m[1]));
  }

  function prepareExamples(w) {
    const examples = (w.examples || []).map((ex) => ({
      ...ex,
      isDickens: Boolean(ex.isDickens) || /\bDickens\b/.test(ex.author || ''),
      offPos: isOffPosExample(ex.text || '', w.Word || '', w['Part of Speech']),
    }));
    // Quotes that match the entry's part of speech come first
    examples.sort((a, b) => Number(a.offPos) - Number(b.offPos));
    return {
      examples,
      _hasDickens: Boolean(w['Example (Dickens)']) || examples.some((ex) => ex.isDickens),
    };
  }

  function rebuildWordIndex() {
    const combined = [...state.baseWords, ...state.customWords];
    state.words = combined.map((w) => ({
      ...w,
      ...prepareExamples(w),
      _wLower: (w.Word || '').toLowerCase(),
      _meaningLower: (w.Meaning || '').toLowerCase(),
      _shadeLower: (w['Shade of Meaning'] || '').toLowerCase(),
      _synLower: (w.Synonyms || '').toLowerCase(),
    }));

    state.formIndex = null;
    state.byId = new Map();
    state.byWordLower = new Map();
    for (const w of state.words) {
      state.byId.set(w.id, w);
      if (!state.byWordLower.has(w._wLower)) {
        state.byWordLower.set(w._wLower, []);
      }
      state.byWordLower.get(w._wLower).push(w);
    }

    state.themes = [...new Set(state.words.map((w) => w.Theme).filter(Boolean))].sort();
    const presentFamilies = new Set(state.words.map((w) => w['Emotion Family']).filter(Boolean));
    state.families = EMOTION_FAMILIES_ORDER.filter((f) => presentFamilies.has(f));
    for (const f of presentFamilies) {
      if (!state.families.includes(f)) state.families.push(f);
    }
    if (state.families.length && !state.families.includes(state.ladderFamily)) {
      state.ladderFamily = state.families[0];
    }

    const prevRevTheme = $('#rev-theme').value;
    $('#rev-theme').innerHTML = '<option value="">All Themes</option>' +
      state.themes.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
    $('#rev-theme').value = prevRevTheme;

    const prevQuizFam = $('#quiz-family').value;
    $('#quiz-family').innerHTML = '<option value="">All Families</option>' +
      state.families.map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('');
    $('#quiz-family').value = prevQuizFam;

    $('#header-word-count').textContent = `${state.words.length.toLocaleString()} Words · Offline Literary Studio`;
    const searchInput = $('#dict-search');
    if (searchInput) {
      searchInput.placeholder = `Search ${state.words.length.toLocaleString()} words, meanings, or shades…`;
    }
  }

  function saveProgress() {
    try {
      localStorage.setItem(STORAGE_PROGRESS_KEY, JSON.stringify(state.progress));
    } catch (_) {}
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(state.settings));
    } catch (_) {}
  }

  function getWordProgress(id) {
    const p = state.progress[id];
    if (!p) return { streak: 0, correct: 0, attempts: 0, lastSeen: 0 };
    return p;
  }

  function getMasteryStatus(id) {
    const p = state.progress[id];
    if (!p || p.attempts === 0) return 'New';
    if (p.streak >= state.settings.masteryThreshold) return 'Mastered';
    return 'Learning';
  }

  function addDays(ts, days) {
    // Start of the local day, so tomorrow's review is available from midnight
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + days);
    return d.getTime();
  }

  function nextDueAfter(streak, ts) {
    if (streak <= 0) return ts;
    return addDays(ts, REVIEW_INTERVAL_DAYS[Math.min(streak, REVIEW_INTERVAL_DAYS.length) - 1]);
  }

  // Progress saved by v1.0/v1.1 has no due date, so derive one from the last review
  function getDueAt(id) {
    const p = state.progress[id];
    if (!p || !p.attempts) return Infinity;
    return typeof p.due === 'number' ? p.due : nextDueAfter(p.streak, p.lastSeen || 0);
  }

  function isDue(id) {
    return getDueAt(id) <= Date.now();
  }

  function recordAnswer(id, isCorrect) {
    const prev = getWordProgress(id);
    const now = Date.now();
    // Extra practice before a word is due never advances the streak; only spaced reviews do.
    const counts = !prev.attempts || isDue(id);
    const streak = isCorrect ? prev.streak + (counts ? 1 : 0) : 0;
    const next = {
      streak,
      correct: prev.correct + (isCorrect ? 1 : 0),
      attempts: prev.attempts + 1,
      lastSeen: now,
      due: isCorrect && !counts ? getDueAt(id) : nextDueAfter(streak, now),
    };
    state.progress[id] = next;
    saveProgress();
    return next;
  }

  function describeNextReview(id) {
    const due = getDueAt(id);
    if (due <= Date.now()) return 'Review again today';
    const days = Math.round((due - addDays(Date.now(), 0)) / 86400000);
    return days <= 1 ? 'Next review tomorrow' : `Next review in ${days} days`;
  }

  function computeGroupMastery(wordList) {
    let mastered = 0;
    let learning = 0;
    let fresh = 0;
    for (const w of wordList) {
      const st = getMasteryStatus(w.id);
      if (st === 'Mastered') mastered++;
      else if (st === 'Learning') learning++;
      else fresh++;
    }
    const total = wordList.length || 1;
    return {
      total: wordList.length,
      mastered,
      learning,
      fresh,
      masteredPct: Math.round((mastered / total) * 100),
      learningPct: Math.round((learning / total) * 100),
    };
  }

  // ------------------------------------------------------------------------
  // Audio Pronunciation (Local cached file -> Web Speech API offline fallback)
  // ------------------------------------------------------------------------

  function stopAudio() {
    if (state.currentAudio) {
      try {
        state.currentAudio.pause();
        state.currentAudio.currentTime = 0;
      } catch (_) {}
      state.currentAudio = null;
    }
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {}
    }
    $$('.audio-btn.playing').forEach((b) => b.classList.remove('playing'));
  }

  function speakTTS(wordText, btnEl) {
    // Native Android APK offline TextToSpeech bridge (works even when WebView speechSynthesis is disabled)
    if (window.AndroidBridge && typeof window.AndroidBridge.speak === 'function') {
      if (btnEl) {
        btnEl.classList.add('playing');
        setTimeout(() => btnEl.classList.remove('playing'), 900);
      }
      window.AndroidBridge.speak(wordText, Number(state.settings.ttsRate) || 0.95);
      return;
    }
    if (!('speechSynthesis' in window)) {
      showToast('Pronunciation audio unavailable in this browser.');
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(wordText);
      utter.lang = 'en-US';
      utter.rate = Number(state.settings.ttsRate) || 0.95;
      if (state.settings.ttsVoiceURI) {
        const voices = window.speechSynthesis.getVoices();
        const found = voices.find((v) => v.voiceURI === state.settings.ttsVoiceURI);
        if (found) utter.voice = found;
      }
      if (btnEl) btnEl.classList.add('playing');
      utter.onend = () => { if (btnEl) btnEl.classList.remove('playing'); };
      utter.onerror = () => { if (btnEl) btnEl.classList.remove('playing'); };
      window.speechSynthesis.speak(utter);
    } catch (_) {
      if (btnEl) btnEl.classList.remove('playing');
    }
  }

  function playPronunciation(entry, btnEl) {
    stopAudio();
    if (!entry) return;
    if (entry.audio) {
      const audio = new Audio(`./${entry.audio}`);
      state.currentAudio = audio;
      if (btnEl) btnEl.classList.add('playing');
      audio.onended = () => {
        if (btnEl) btnEl.classList.remove('playing');
        state.currentAudio = null;
      };
      audio.onerror = () => {
        state.currentAudio = null;
        speakTTS(entry.Word, btnEl);
      };
      audio.play().catch(() => {
        state.currentAudio = null;
        speakTTS(entry.Word, btnEl);
      });
    } else {
      speakTTS(entry.Word, btnEl);
    }
  }

  function populateVoices() {
    const select = $('#setting-tts-voice');
    if (!select || !('speechSynthesis' in window)) return;
    const voices = window.speechSynthesis.getVoices().filter((v) => /^en/i.test(v.lang));
    if (!voices.length) return;
    select.innerHTML = '<option value="">System Default (English)</option>' +
      voices
        .map((v) => `<option value="${esc(v.voiceURI)}">${esc(v.name)} (${esc(v.lang)})</option>`)
        .join('');
    select.value = state.settings.ttsVoiceURI || '';
  }

  // ------------------------------------------------------------------------
  // Badge & Read-Only Word Card Rendering
  // ------------------------------------------------------------------------

  function difficultyBadgeClass(diff) {
    if (diff === 'Basic') return 'badge-diff-basic';
    if (diff === 'Common') return 'badge-diff-common';
    return 'badge-diff-advanced';
  }

  function toneBadgeClass(tone) {
    const t = (tone || '').toLowerCase();
    if (t.startsWith('positive')) return 'badge-tone-positive';
    if (t.startsWith('negative')) return 'badge-tone-negative';
    return 'badge-tone-neutral';
  }

  // Card quotes are wrapped in double quotes, so dialogue inside them uses single quotes
  function toInnerQuotes(text) {
    return String(text || '')
      .replace(/“/g, '‘')
      .replace(/”/g, '’')
      .replace(/(^|[\s(\[—–-])"/g, '$1‘')
      .replace(/"/g, '’');
  }

  function highlightWordInSentence(sentence, word) {
    const safe = esc(sentence);
    if (!word) return safe;
    const base = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stem = word.length > 4 ? base.slice(0, -1) + '[a-zA-Z]*' : base + '[a-zA-Z]*';
    try {
      const re = new RegExp(`\\b(${base}|${stem})\\b`, 'gi');
      return safe.replace(re, '<mark>$1</mark>');
    } catch (_) {
      return safe;
    }
  }

  function renderIntensityPips(intensity) {
    if (!intensity) return '';
    let html = '<span class="intensity-pips" aria-label="Intensity ' + intensity + ' of 5">';
    for (let i = 1; i <= 5; i++) {
      html += `<span class="intensity-pip ${i <= intensity ? 'on-' + intensity : ''}"></span>`;
    }
    html += '</span>';
    return html;
  }

  function renderRelChips(list, context) {
    if (!list || !list.length) {
      return '<span style="color:var(--ink-muted);font-size:0.84rem;">None listed</span>';
    }
    return list
      .map((term) => {
        const matches = state.byWordLower.get(term.toLowerCase());
        if (matches && matches.length) {
          const targetId = matches[0].id;
          return `<button type="button" class="rel-chip clickable" data-jump-id="${esc(targetId)}" data-jump-ctx="${esc(context)}" title="Jump to ${esc(matches[0].Word)}">${esc(term)} <span class="rel-chip-arrow">&rarr;</span></button>`;
        }
        return `<span class="rel-chip">${esc(term)}</span>`;
      })
      .join('');
  }

  /**
   * Renders the strictly read-only literary Word Card.
   * Contains ZERO editable inputs or note fields.
   */
  function renderWordCardHTML(entry, context = 'dict') {
    const status = getMasteryStatus(entry.id);
    const prog = getWordProgress(entry.id);
    const threshold = state.settings.masteryThreshold;
    const statusCls =
      status === 'Mastered'
        ? 'badge-mastery-mastered'
        : status === 'Learning'
          ? 'badge-mastery-learning'
          : 'badge-mastery-new';

    let streakDots = '';
    for (let i = 0; i < threshold; i++) {
      streakDots += `<span class="streak-dot ${i < prog.streak ? 'filled' : ''}"></span>`;
    }

    const homographs = (state.byWordLower.get(entry.Word.toLowerCase()) || []).filter((h) => h.id !== entry.id);
    const homographNotice = homographs.length
      ? `<div style="margin-top:0.55rem;font-size:0.82rem;color:var(--ink-muted);">
          Also listed as: ${homographs
            .map((h) => `<button type="button" class="text-link-btn" data-jump-id="${esc(h.id)}" data-jump-ctx="${esc(context)}">${esc(h.Word)} (${esc(h['Part of Speech'])})</button>`)
            .join(', ')}
        </div>`
      : '';

    const shadeHTML = entry['Shade of Meaning']
      ? `<div class="wc-shade-callout">
          <span class="wc-shade-label">Shade</span>
          <span class="wc-shade-text">${esc(entry['Shade of Meaning'])}</span>
        </div>`
      : '';

    const ladderBanner = entry['Emotion Family']
      ? `<div class="wc-ladder-banner">
          <div>
            <span class="wc-meta-label" style="display:block;">Emotion Ladder</span>
            <strong>${esc(entry['Emotion Family'])}</strong>
            ${entry['Intensity (1-5)'] ? `&middot; Intensity ${entry['Intensity (1-5)']}/5 (${INTENSITY_LABELS[entry['Intensity (1-5)']] || ''}) ${renderIntensityPips(entry['Intensity (1-5)'])}` : ''}
            <div style="font-size:0.8rem;color:var(--ink-secondary);margin-top:0.2rem;">
              ${entry.Energy ? `Energy: <strong>${esc(entry.Energy)}</strong>` : ''}
              ${entry.Duration ? ` &middot; Duration: <strong>${esc(entry.Duration)}</strong>` : ''}
            </div>
          </div>
          <button type="button" class="primary-outline-btn" data-open-ladder="${esc(entry['Emotion Family'])}" data-open-intensity="${entry['Intensity (1-5)'] || 0}">
            View in Ladder &rarr;
          </button>
        </div>`
      : '';

    const examplesHTML = (entry.examples && entry.examples.length)
      ? entry.examples
          .map((ex) => {
            if (ex.isOriginal) {
              return `<blockquote class="example-quote">
              <p class="example-text">${highlightWordInSentence(ex.text, entry.Word)}</p>
              <footer class="example-attrib">Example sentence written for Lexicon</footer>
            </blockquote>`;
            }
            const isD = Boolean(ex.isDickens);
            const attrib = isD
              ? `<span class="dickens-tag">Charles Dickens</span> <em>${esc(ex.book || 'Selected Works')}</em>`
              : ex.author && ex.book
                ? `<span>${esc(ex.author)}, <em>${esc(ex.book)}</em></span>`
                : `<span>${esc(ex.source || 'Literary Citation')}</span>`;
            return `<blockquote class="example-quote ${isD ? 'is-dickens' : ''}">
              <p class="example-text">&ldquo;${highlightWordInSentence(toInnerQuotes(ex.text), entry.Word)}&rdquo;</p>
              <footer class="example-attrib">&mdash; ${attrib}</footer>
            </blockquote>`;
          })
          .join('')
      : `<p style="color:var(--ink-muted);font-style:italic;margin:0;">No literary quotation archived for this entry yet.</p>`;

    return `
      <div class="word-card">
        <header class="wc-header">
          <div>
            <div class="wc-title-row">
              <h1 class="wc-word">${esc(entry.Word)}</h1>
            </div>
            <div class="wc-pronunciation">
              ${entry.ipa ? `<span class="wc-ipa">${esc(entry.ipa)}</span>` : '<span class="wc-ipa" style="opacity:0.65;">TTS ready</span>'}
              <button type="button" class="audio-btn" data-play-word="${esc(entry.id)}" aria-label="Listen to pronunciation of ${esc(entry.Word)}">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
                <span>Listen</span>
              </button>
            </div>
            ${homographNotice}
          </div>
          <div class="wc-mastery-box" title="Mastery status updated via Quiz Trainer">
            <span class="badge ${statusCls}">${esc(status)}</span>
            <div class="streak-dots" aria-label="Streak ${prog.streak} of ${threshold}">${streakDots}</div>
          </div>
        </header>

        <div class="badge-row wc-badges">
          <span class="badge badge-pos">${esc(entry['Part of Speech'])}</span>
          <span class="badge ${difficultyBadgeClass(entry['Difficulty Level'])}">${esc(entry['Difficulty Level'])}</span>
          <span class="badge ${toneBadgeClass(entry.Tone)}">Tone: ${esc(entry.Tone)}</span>
          <span class="badge badge-register">${esc(entry.Register)}</span>
        </div>

        ${shadeHTML}

        <p class="wc-meaning">${esc(entry.Meaning)}</p>

        <div class="wc-meta-grid">
          <div class="wc-meta-item">
            <span class="wc-meta-label">Theme</span>
            <span class="wc-meta-val">${esc(entry.Theme || '—')}</span>
          </div>
          <div class="wc-meta-item">
            <span class="wc-meta-label">Application</span>
            <span class="wc-meta-val">${esc(entry.Application || '—')}</span>
          </div>
          <div class="wc-meta-item">
            <span class="wc-meta-label">Register</span>
            <span class="wc-meta-val">${esc(entry.Register || '—')}</span>
          </div>
          ${/[a-z]/i.test(entry.Source || '') ? `<div class="wc-meta-item">
            <span class="wc-meta-label">Source</span>
            <span class="wc-meta-val">${esc(entry.Source)}</span>
          </div>` : ''}
        </div>

        ${ladderBanner}

        <section class="wc-section">
          <h2 class="wc-section-title">${(entry.examples || []).some((ex) => !ex.isOriginal) ? 'Literary &amp; Classic Examples' : 'Example'} (${(entry.examples || []).length})</h2>
          <div class="examples-list">${examplesHTML}</div>
        </section>

        <div class="rel-grid">
          <div>
            <h2 class="wc-section-title">Synonyms</h2>
            <div class="chip-list">${renderRelChips(entry.synonymsList, context)}</div>
          </div>
          <div>
            <h2 class="wc-section-title">Antonyms</h2>
            <div class="chip-list">${renderRelChips(entry.antonymsList, context)}</div>
          </div>
        </div>
      </div>
    `;
  }

  // ------------------------------------------------------------------------
  // VIEW 1: Offline Dictionary & Fuzzy/Prefix Search
  // ------------------------------------------------------------------------

  function levenshteinSmall(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 3;
    const dp = Array.from({ length: a.length + 1 }, (_, i) => i);
    for (let j = 1; j <= b.length; j++) {
      let prev = dp[0];
      dp[0] = j;
      for (let i = 1; i <= a.length; i++) {
        const tmp = dp[i];
        dp[i] = a[i - 1] === b[j - 1]
          ? prev
          : 1 + Math.min(prev, dp[i], dp[i - 1]);
        prev = tmp;
      }
    }
    return dp[a.length];
  }

  function isSubsequence(q, text) {
    let qi = 0;
    for (let i = 0; i < text.length && qi < q.length; i++) {
      if (text[i] === q[qi]) qi++;
    }
    return qi === q.length;
  }

  // Direct matches: the word itself, then whole words in its shade, synonyms and meaning
  function scoreDirectMatch(entry, q, wholeWord, wordStart) {
    const w = entry._wLower;
    if (w === q) return 1000;
    if (w.startsWith(q)) return 800 - (w.length - q.length);
    if (wholeWord.test(entry._synLower)) return 700;
    if (wholeWord.test(entry._shadeLower)) return 680;
    if (wholeWord.test(entry._meaningLower)) return 660;
    if (q.length < 3) return w.includes(q) ? 400 : 0;
    if (wordStart.test(entry._synLower)) return 560;
    if (wordStart.test(entry._shadeLower)) return 540;
    if (wordStart.test(entry._meaningLower)) return 520;
    const idx = w.indexOf(q);
    if (idx !== -1) return 400 - idx * 5;
    return 0;
  }

  // Spelling-mistake matches, used only when nothing matches directly
  function scoreFuzzyMatch(entry, q) {
    if (q.length < 3) return 0;
    const w = entry._wLower;
    const dist = Math.min(levenshteinSmall(q, w), levenshteinSmall(q, w.slice(0, q.length)));
    if (dist <= 1) return 300 - dist * 40;
    if (dist === 2 && q.length >= 5) return 180;
    if (q.length >= 4 && isSubsequence(q, w)) return 120 - (w.length - q.length);
    return 0;
  }

  function searchWords(pool, q) {
    const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wholeWord = new RegExp(`(?:^|[^\\p{L}])${safe}(?![\\p{L}])`, 'u');
    const wordStart = new RegExp(`(?:^|[^\\p{L}])${safe}`, 'u');
    const collect = (score) => pool
      .map((w) => ({ w, sc: score(w) }))
      .filter((x) => x.sc > 0)
      .sort((a, b) => b.sc - a.sc || a.w.Word.localeCompare(b.w.Word))
      .map((x) => x.w);
    const direct = collect((w) => scoreDirectMatch(w, q, wholeWord, wordStart));
    return direct.length ? direct : collect((w) => scoreFuzzyMatch(w, q));
  }

  function applyDictionaryFilters() {
    const q = state.dictQuery.trim().toLowerCase();
    const qf = state.dictQuickFilter;
    const letter = state.dictLetter;

    let pool = state.words;
    if (qf === 'dickens') {
      pool = pool.filter((w) => w._hasDickens);
    } else if (qf === 'mood') {
      pool = pool.filter((w) => Boolean(w['Emotion Family']));
    } else if (qf === 'Basic' || qf === 'Common' || qf === 'Advanced') {
      pool = pool.filter((w) => w['Difficulty Level'] === qf);
    } else if (qf === 'Mastered') {
      pool = pool.filter((w) => getMasteryStatus(w.id) === 'Mastered');
    }

    if (letter) {
      pool = pool.filter((w) => w.Word.charAt(0).toUpperCase() === letter);
    }

    if (q) {
      state.dictFiltered = searchWords(pool, q);
    } else {
      state.dictFiltered = pool.slice().sort((a, b) => a.Word.localeCompare(b.Word));
    }

    state.dictRenderLimit = 80;
    renderDictionaryList();

    // Ensure selected word is valid or auto-select first on desktop
    if (state.dictFiltered.length > 0) {
      const stillInList = state.dictFiltered.some((w) => w.id === state.selectedWordId);
      if (!stillInList && !state.selectedWordId) {
        selectDictionaryWord(state.dictFiltered[0].id, false, false);
      } else if (window.innerWidth > 920 && (!stillInList || state.dictFiltered[0]._wLower === q)) {
        selectDictionaryWord(state.dictFiltered[0].id, false, false);
      } else if (state.cardIsEmpty) {
        selectDictionaryWord(stillInList ? state.selectedWordId : state.dictFiltered[0].id, false, false);
      }
    } else {
      state.cardIsEmpty = true;
      $('#word-card-container').innerHTML = `
        <div class="empty-state">
          <h3>No matching words</h3>
          <p>Try a broader spelling or clear your active filter.</p>
        </div>
      `;
    }
  }

  function renderDictionaryList() {
    const listEl = $('#dict-word-list');
    const total = state.dictFiltered.length;
    $('#dict-result-count').textContent = `${total.toLocaleString()} ${total === 1 ? 'word' : 'words'}`;

    if (total === 0) {
      listEl.innerHTML = '<div style="padding:1.5rem;text-align:center;color:var(--ink-muted);font-size:0.88rem;">No words found.</div>';
      return;
    }

    const slice = state.dictFiltered.slice(0, state.dictRenderLimit);
    let html = slice
      .map((w) => {
        const isSel = w.id === state.selectedWordId;
        const st = getMasteryStatus(w.id);
        return `
          <button type="button" class="word-list-item ${isSel ? 'selected' : ''}" data-select-word="${esc(w.id)}" role="option" aria-selected="${isSel}">
            <div class="wli-top">
              <div>
                <span class="wli-word">${esc(w.Word)}</span>
                <span class="wli-pos">${esc(w['Part of Speech'])}</span>
              </div>
              <span class="badge ${difficultyBadgeClass(w['Difficulty Level'])}" style="font-size:0.66rem;padding:0.18rem 0.45rem;">${esc(w['Difficulty Level'])}</span>
            </div>
            <div class="wli-meaning">${esc(w.Meaning)}</div>
            <div class="wli-meta">
              ${w['Shade of Meaning'] ? `<span class="micro-tag shade">${esc(w['Shade of Meaning'])}</span>` : ''}
              ${w._hasDickens ? '<span class="micro-tag dickens">Dickens</span>' : ''}
              ${st === 'Mastered' ? '<span class="micro-tag" style="color:var(--sage);background:var(--sage-soft);">Mastered</span>' : ''}
            </div>
          </button>
        `;
      })
      .join('');

    if (total > state.dictRenderLimit) {
      const rem = total - state.dictRenderLimit;
      html += `<button type="button" class="load-more-btn" id="dict-load-more">Show more (${rem.toLocaleString()} remaining)</button>`;
    }
    listEl.innerHTML = html;
  }

  function openMobileDetail() {
    if (window.innerWidth > 920) return;
    if (!$('#dict-layout').classList.contains('mobile-detail-open')) {
      $('#dict-layout').classList.add('mobile-detail-open');
      history.pushState({ view: 'dictionary', detail: true }, '', '#dictionary');
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function selectDictionaryWord(id, pushHistory = true, showDetail = true) {
    const entry = state.byId.get(id);
    if (!entry) return;
    if (pushHistory && state.selectedWordId && state.selectedWordId !== id) {
      state.dictHistory.push(state.selectedWordId);
      if (state.dictHistory.length > 25) state.dictHistory.shift();
    }
    state.selectedWordId = id;

    // Update list selection highlight
    $$('.word-list-item.selected').forEach((el) => {
      el.classList.remove('selected');
      el.setAttribute('aria-selected', 'false');
    });
    const activeItem = $(`.word-list-item[data-select-word="${CSS.escape(id)}"]`);
    if (activeItem) {
      activeItem.classList.add('selected');
      activeItem.setAttribute('aria-selected', 'true');
    }

    state.cardIsEmpty = false;
    $('#word-card-container').innerHTML = renderWordCardHTML(entry, 'dict');

    // Back bar (mobile detail OR synonym jump history)
    const navBar = $('#detail-nav-bar');
    const isMobile = window.innerWidth <= 920;
    if (showDetail) openMobileDetail();
    if (state.dictHistory.length > 0 || (isMobile && $('#dict-layout').classList.contains('mobile-detail-open'))) {
      navBar.hidden = false;
      const lastPrev = state.dictHistory.length ? state.byId.get(state.dictHistory[state.dictHistory.length - 1]) : null;
      $('#detail-back-btn').innerHTML = lastPrev ? `&larr; Back to ${esc(lastPrev.Word)}` : '&larr; Word List';
      const trailWords = state.dictHistory.slice(-3).map((hid) => state.byId.get(hid)?.Word).filter(Boolean);
      $('#detail-trail').textContent = trailWords.length ? trailWords.join(' › ') + ' › ' + entry.Word : '';
    } else {
      navBar.hidden = true;
    }
  }

  // ------------------------------------------------------------------------
  // Look up a word sent by another app (Moon+ Reader, text selection, Share) or by ?lookup= in the URL
  // ------------------------------------------------------------------------
  function verbForms(w) {
    if (/[^aeiou]y$/.test(w)) return [`${w.slice(0, -1)}ies`, `${w.slice(0, -1)}ied`, `${w}ing`];
    if (/ie$/.test(w)) return [`${w}s`, `${w}d`, `${w.slice(0, -2)}ying`];
    if (/e$/.test(w)) return [`${w}s`, `${w}d`, `${w.slice(0, -1)}ing`, `${w}ing`];
    const forms = [`${w}${/(?:s|x|z|ch|sh|o)$/.test(w) ? 'es' : 's'}`, `${w}ed`, `${w}ing`];
    if (/[^aeiou][aeiou][bcdfgklmnprtvz]$/.test(w)) {
      const last = w.slice(-1) === 'c' ? 'k' : w.slice(-1);
      forms.push(`${w}${last}ed`, `${w}${last}ing`);
    }
    return forms;
  }

  function nounForms(w) {
    if (/[^aeiou]y$/.test(w)) return [`${w.slice(0, -1)}ies`];
    if (/sis$/.test(w)) return [`${w.slice(0, -2)}es`];
    return [`${w}${/(?:s|x|z|ch|sh)$/.test(w) ? 'es' : 's'}`];
  }

  function adjectiveForms(w) {
    const stem = /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}i` : w;
    const adverb = /ic$/.test(w) ? `${w}ally` : /[^aeiou]le$/.test(w) ? `${w.slice(0, -1)}y` : /ll$/.test(w) ? `${w}y` : `${stem}ly`;
    const base = stem.replace(/e$/, '');
    return [adverb, `${stem}ness`, `${base}er`, `${base}est`];
  }

  function wordFormIndex() {
    if (state.formIndex) return state.formIndex;
    const index = new Map();
    for (const w of state.words) {
      const pos = w['Part of Speech'];
      const forms = pos === 'Verb' ? verbForms(w._wLower) : pos === 'Noun' ? nounForms(w._wLower) : pos === 'Adjective' ? adjectiveForms(w._wLower) : [];
      for (const f of forms) {
        if (!index.has(f)) index.set(f, []);
        index.get(f).push(w);
      }
    }
    state.formIndex = index;
    return index;
  }

  function findLexiconEntries(term) {
    const t = term.toLowerCase();
    const plain = t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const american = plain
      .replace(/is(e|es|ed|ing|ation|ations)$/, 'iz$1')
      .replace(/our(s|ed|ing|ful|less|able)?$/, 'or$1');
    const spellings = [...new Set([t, plain, american])];
    for (const s of spellings) {
      const hit = state.byWordLower.get(s) || wordFormIndex().get(s);
      if (hit) return hit;
    }
    // Some entries are themselves verb forms, e.g. "cosset" should find Cosseted
    if (plain.length >= 4) {
      for (const f of verbForms(plain).filter((x) => !x.endsWith('s'))) {
        const hit = state.byWordLower.get(f);
        if (hit) return hit;
      }
    }
    return [];
  }

  function lookupChips(entries) {
    return entries
      .map((w) => `<button type="button" class="rel-chip clickable" data-lookup-id="${esc(w.id)}">${esc(w.Word)} <em>${esc(w['Part of Speech'])}</em></button>`)
      .join('');
  }

  function performLookup(rawText) {
    const text = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    if (!text) return;
    if (!$('#word-modal').hidden) closeWordModal('keep-history');
    if (state.activeView !== 'dictionary') switchView('dictionary');
    state.dictHistory = [];

    const tokens = (text.match(/\p{L}[\p{L}\p{M}]*(?:[-'’]\p{L}[\p{L}\p{M}]*)*/gu) || []).map((t) => t.replace(/['’]s$/i, ''));
    const term = tokens.join(' ');
    let found = findLexiconEntries(term);
    if (!found.length && tokens.length > 1) {
      found = tokens.flatMap((t) => findLexiconEntries(t));
    }
    found = [...new Map(found.map((w) => [w.id, w])).values()].slice(0, 12);

    if (!found.length) {
      renderLookupMiss(tokens.length && tokens.length <= 3 ? term : '', text);
      return;
    }

    const first = found[0];
    // Other entries for the same word are already linked on its card
    const others = found.filter((w) => w._wLower !== first._wLower);
    selectDictionaryWord(first.id, false, true);
    const exact = first._wLower === term.toLowerCase();
    if (!exact || others.length) {
      const shown = text.length > 60 ? `${text.slice(0, 60)}…` : text;
      $('#word-card-container').insertAdjacentHTML('afterbegin', `
        <div class="lookup-note">
          ${exact ? '' : `<span>You looked up &ldquo;${esc(shown)}&rdquo;</span>`}
          ${others.length ? `<span>Also in Lexicon:</span>${lookupChips(others)}` : ''}
        </div>
      `);
    }
  }

  function renderLookupMiss(term, text) {
    const shown = term || (text.length > 60 ? `${text.slice(0, 60)}…` : text);
    const near = term && !term.includes(' ')
      ? state.words
        .map((w) => ({ w, sc: scoreFuzzyMatch(w, term.toLowerCase()) }))
        .filter((x) => x.sc >= 180)
        .sort((a, b) => b.sc - a.sc)
        .slice(0, 4)
        .map((x) => x.w)
      : [];
    state.cardIsEmpty = true;
    state.lookupTerm = term;
    $('#word-card-container').innerHTML = `
      <div class="empty-state">
        <h3>&ldquo;${esc(shown)}&rdquo; is not in Lexicon</h3>
        ${term ? `<p>You can look it up online and add it to your words.</p>
        <button type="button" class="primary-btn" id="lookup-online-btn">Look It Up Online</button>` : '<p>Select a single word to look it up.</p>'}
        <p class="lookup-status" id="lookup-status" role="status"></p>
        ${near.length ? `<div class="lookup-near"><span>Similar spelling:</span>${lookupChips(near)}</div>` : ''}
      </div>
    `;
    openMobileDetail();
    const navBar = $('#detail-nav-bar');
    navBar.hidden = window.innerWidth > 920;
    $('#detail-back-btn').innerHTML = '&larr; Word List';
    $('#detail-trail').textContent = '';
  }

  async function lookUpOnline() {
    const term = state.lookupTerm;
    const btn = $('#lookup-online-btn');
    if (!term || !btn) return;
    btn.disabled = true;
    btn.textContent = 'Looking It Up…';
    $('#lookup-status').textContent = '';
    try {
      const { entry } = await fetchWordEntourage(term);
      if (!btn.isConnected || state.lookupTerm !== term) return;
      state.lookupEntry = entry;
      $('#word-card-container').innerHTML = `
        <div class="lookup-note">
          <span>Found online, not saved yet</span>
          <button type="button" class="primary-btn" id="lookup-add-btn">Add to Lexicon</button>
        </div>
        ${renderWordCardHTML({ ...entry, ...prepareExamples(entry) }, 'dict')}
      `;
    } catch (err) {
      if (!btn.isConnected) return;
      btn.disabled = false;
      btn.textContent = 'Try Again';
      $('#lookup-status').textContent = navigator.onLine === false
        ? 'You are offline. Connect to the internet and try again.'
        : `Could not find "${term}" online. Check the spelling or your connection.`;
    }
  }

  function addLookupEntry() {
    const entry = state.lookupEntry;
    if (!entry) return;
    state.lookupEntry = null;
    refreshSharedData();
    state.customWords.push(entry);
    saveCustomWords();
    rebuildWordIndex();
    applyDictionaryFilters();
    renderQuizMasteryBars();
    selectDictionaryWord(entry.id, false, true);
    showToast(`Added "${entry.Word}" to Lexicon!`);
  }

  // The app can be open twice (e.g. normally and from a reader), so pick up what the other copy saved
  function refreshSharedData() {
    if (!state.baseWords.length) return;
    try {
      const progress = JSON.parse(localStorage.getItem(STORAGE_PROGRESS_KEY) || '{}');
      if (isPlainObject(progress)) state.progress = progress;
      const custom = JSON.parse(localStorage.getItem(STORAGE_CUSTOM_WORDS_KEY) || '[]');
      if (Array.isArray(custom) && JSON.stringify(custom) !== JSON.stringify(state.customWords)) {
        state.customWords = custom;
        rebuildWordIndex();
        applyDictionaryFilters();
        if (state.activeView === 'settings') renderSettingsView();
      }
    } catch (_) {}
  }

  // While a word from another app is open, phones hide the search tools to leave room for the card
  function setLookupMode(on) {
    state.lookupMode = on;
    document.body.classList.toggle('lookup-mode', on);
  }

  function closeMobileDetail(fromHistory) {
    setLookupMode(false);
    $('#dict-layout').classList.remove('mobile-detail-open');
    $('#detail-nav-bar').hidden = true;
    state.dictHistory = [];
    if (fromHistory !== true && history.state && history.state.detail) history.back();
  }

  function buildAlphaStrip() {
    const letters = ['All', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')];
    $('#alpha-strip').innerHTML = letters
      .map((l) => `<button type="button" class="alpha-btn ${l === 'All' ? 'active' : ''}" data-letter="${l === 'All' ? '' : l}">${l}</button>`)
      .join('');
  }

  // ------------------------------------------------------------------------
  // VIEW 2: Emotion Ladders (Mood & Intensity Studio)
  // ------------------------------------------------------------------------

  function closeFamilyDropdown() {
    const dd = $('#ladder-family-dropdown');
    const trig = $('#ladder-family-trigger');
    if (dd) dd.hidden = true;
    if (trig) trig.setAttribute('aria-expanded', 'false');
  }

  function renderEmotionLadders() {
    // Render dropdown family list (tap-to-open, zero horizontal sliding)
    const familyListEl = $('#ladder-family-list');
    familyListEl.innerHTML = state.families
      .map((fam) => {
        const famWords = state.words.filter((w) => w['Emotion Family'] === fam);
        const m = computeGroupMastery(famWords);
        const active = fam === state.ladderFamily;
        return `
          <button type="button" class="family-btn ${active ? 'active' : ''}" data-family="${esc(fam)}" role="option" aria-selected="${active}">
            <div class="family-btn-top">
              <span class="family-btn-name">${active ? '&#10003; ' : ''}${esc(fam)}</span>
              <span class="family-btn-count">${famWords.length}</span>
            </div>
            <div class="mini-progress" title="${m.mastered} mastered, ${m.learning} learning">
              <div class="mini-progress-mastered" style="width:${m.masteredPct}%"></div>
              <div class="mini-progress-learning" style="width:${m.learningPct}%"></div>
            </div>
          </button>
        `;
      })
      .join('');

    // Filter active family words
    const allInFamily = state.words.filter((w) => w['Emotion Family'] === state.ladderFamily);
    let filtered = allInFamily.slice();
    if (state.ladderIntensity > 0) {
      filtered = filtered.filter((w) => w['Intensity (1-5)'] === state.ladderIntensity);
    }
    if (state.ladderEnergy) {
      filtered = filtered.filter((w) => w.Energy === state.ladderEnergy);
    }
    if (state.ladderDuration) {
      filtered = filtered.filter((w) => w.Duration === state.ladderDuration);
    }
    if (state.ladderRegister) {
      filtered = filtered.filter((w) => w.Register === state.ladderRegister);
    }

    const famMastery = computeGroupMastery(allInFamily);
    $('#ladder-active-family').textContent = state.ladderFamily;
    $('#ladder-family-stats').textContent =
      `Showing ${filtered.length} of ${allInFamily.length} words · ${famMastery.masteredPct}% mastered`;

    $$('#ladder-intensity-pills .pill-btn').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.val) === state.ladderIntensity);
    });

    const rungsEl = $('#ladder-rungs');
    if (filtered.length === 0) {
      rungsEl.innerHTML = `
        <div class="empty-state">
          <h3>No words match these sub-filters</h3>
          <p>Try resetting Energy, Duration, Register, or Intensity focus to "All".</p>
        </div>
      `;
      return;
    }

    const levels = state.ladderIntensity > 0 ? [state.ladderIntensity] : [1, 2, 3, 4, 5];
    let html = '';
    for (const lvl of levels) {
      const rungWords = filtered
        .filter((w) => w['Intensity (1-5)'] === lvl)
        .sort((a, b) => a.Word.localeCompare(b.Word));
      if (!rungWords.length) continue;

      html += `
        <section class="ladder-rung rung-level-${lvl}">
          <div class="rung-header">
            <div class="rung-title-wrap">
              <span class="rung-number">${lvl}</span>
              <span class="rung-title">Intensity ${lvl} &mdash; ${INTENSITY_LABELS[lvl]}</span>
            </div>
            <span class="rung-count">${rungWords.length} ${rungWords.length === 1 ? 'word' : 'words'}</span>
          </div>
          <div class="rung-grid">
            ${rungWords
              .map((w) => `
                <button type="button" class="ladder-word-card" data-open-modal="${esc(w.id)}">
                  <div class="lwc-head">
                    <span class="lwc-word">${esc(w.Word)}</span>
                    <span class="lwc-pos">${esc(w['Part of Speech'])}</span>
                  </div>
                  ${w['Shade of Meaning'] ? `<span class="badge badge-shade" style="align-self:flex-start;">${esc(w['Shade of Meaning'])}</span>` : ''}
                  <div class="lwc-meaning">${esc(w.Meaning)}</div>
                  <div class="lwc-tags">
                    <span class="micro-tag">${esc(w.Register)}</span>
                    ${w.Energy ? `<span class="micro-tag">${esc(w.Energy)} energy</span>` : ''}
                    ${w.Duration ? `<span class="micro-tag">${esc(w.Duration)}</span>` : ''}
                  </div>
                </button>
              `)
              .join('')}
          </div>
        </section>
      `;
    }
    rungsEl.innerHTML = html;
  }

  // ------------------------------------------------------------------------
  // VIEW 3: Reverse Mood Lookup (Multi-Attribute Filter)
  // ------------------------------------------------------------------------

  function runReverseLookup() {
    const theme = $('#rev-theme').value;
    const app = $('#rev-application').value;
    const tone = $('#rev-tone').value;
    const reg = $('#rev-register').value;
    const diff = $('#rev-difficulty').value;
    const inten = $('#rev-intensity').value;
    const dickensOnly = $('#rev-dickens-only').checked;
    const sortBy = $('#rev-sort').value;

    let res = state.words.filter((w) => {
      if (theme && w.Theme !== theme) return false;
      if (app && !w.Application.includes(app)) return false;
      if (tone && !w.Tone.includes(tone)) return false;
      if (reg && w.Register !== reg) return false;
      if (diff && w['Difficulty Level'] !== diff) return false;
      if (inten === 'any-mood' && !w['Intensity (1-5)']) return false;
      if (inten && inten !== 'any-mood' && w['Intensity (1-5)'] !== Number(inten)) return false;
      if (dickensOnly && !w._hasDickens) return false;
      return true;
    });

    res.sort((a, b) => {
      if (sortBy === 'alpha-asc') return a.Word.localeCompare(b.Word);
      if (sortBy === 'alpha-desc') return b.Word.localeCompare(a.Word);
      if (sortBy === 'diff-asc') {
        return (DIFFICULTY_RANK[a['Difficulty Level']] || 9) - (DIFFICULTY_RANK[b['Difficulty Level']] || 9) || a.Word.localeCompare(b.Word);
      }
      if (sortBy === 'diff-desc') {
        return (DIFFICULTY_RANK[b['Difficulty Level']] || 0) - (DIFFICULTY_RANK[a['Difficulty Level']] || 0) || a.Word.localeCompare(b.Word);
      }
      if (sortBy === 'int-asc') {
        const ia = a['Intensity (1-5)'] || 99;
        const ib = b['Intensity (1-5)'] || 99;
        return ia - ib || a.Word.localeCompare(b.Word);
      }
      if (sortBy === 'int-desc') {
        const ia = a['Intensity (1-5)'] || -1;
        const ib = b['Intensity (1-5)'] || -1;
        return ib - ia || a.Word.localeCompare(b.Word);
      }
      return 0;
    });

    state.revResults = res;
    state.revLimit = 60;
    renderReverseResults();
  }

  function renderReverseResults() {
    const total = state.revResults.length;
    $('#rev-result-count').textContent = `${total.toLocaleString()} matching ${total === 1 ? 'word' : 'words'}`;
    const grid = $('#rev-results-grid');

    if (total === 0) {
      grid.innerHTML = `
        <div class="empty-state" style="grid-column:1/-1;">
          <h3>No matching words</h3>
          <p>Broaden one or more filter attributes to see matching vocabulary.</p>
        </div>
      `;
      return;
    }

    const slice = state.revResults.slice(0, state.revLimit);
    let html = slice
      .map((w) => `
        <button type="button" class="rev-card" data-open-modal="${esc(w.id)}">
          <div class="rev-card-top">
            <div>
              <span class="rev-word">${esc(w.Word)}</span>
              <span class="wli-pos">${esc(w['Part of Speech'])}</span>
            </div>
            <span class="badge ${difficultyBadgeClass(w['Difficulty Level'])}" style="font-size:0.68rem;">${esc(w['Difficulty Level'])}</span>
          </div>
          <div class="badge-row">
            <span class="badge ${toneBadgeClass(w.Tone)}" style="font-size:0.68rem;padding:0.2rem 0.48rem;">${esc(w.Tone)}</span>
            <span class="badge badge-register" style="font-size:0.68rem;padding:0.2rem 0.48rem;">${esc(w.Register)}</span>
            ${w['Shade of Meaning'] ? `<span class="badge badge-shade" style="font-size:0.68rem;padding:0.2rem 0.48rem;">${esc(w['Shade of Meaning'])}</span>` : ''}
          </div>
          <div class="rev-meaning">${esc(w.Meaning)}</div>
          <div class="rev-foot">
            <span>${esc(w.Theme)}</span>
            <span>${w['Intensity (1-5)'] ? `Intensity ${w['Intensity (1-5)']}/5` : esc(w.Application)}</span>
          </div>
        </button>
      `)
      .join('');

    if (total > state.revLimit) {
      html += `<button type="button" class="load-more-btn" id="rev-load-more" style="grid-column:1/-1;border-radius:var(--radius-md);border:1px solid var(--border);">Load more (${(total - state.revLimit).toLocaleString()} remaining)</button>`;
    }
    grid.innerHTML = html;
  }

  // ------------------------------------------------------------------------
  // VIEW 4: Multi-Mode Quiz Engine
  // ------------------------------------------------------------------------

  function renderQuizMasteryBars() {
    const diffs = ['Basic', 'Common', 'Advanced'];
    $('#quiz-deck-bars').innerHTML = diffs
      .map((d) => {
        const list = state.words.filter((w) => w['Difficulty Level'] === d);
        const m = computeGroupMastery(list);
        return `
          <div class="deck-bar-card">
            <div class="dbc-top">
              <span class="dbc-name">${d} Deck</span>
              <span class="dbc-pct">${m.masteredPct}% Mastered</span>
            </div>
            <div class="stacked-bar">
              <div class="seg-mastered" style="width:${m.masteredPct}%"></div>
              <div class="seg-learning" style="width:${m.learningPct}%"></div>
            </div>
            <div class="dbc-counts">${m.mastered} mastered &middot; ${m.learning} learning &middot; ${m.fresh} new (${m.total})</div>
          </div>
        `;
      })
      .join('');

    $('#quiz-family-bars').innerHTML = state.families
      .map((fam) => {
        const list = state.words.filter((w) => w['Emotion Family'] === fam);
        const m = computeGroupMastery(list);
        return `
          <div class="deck-bar-card" style="padding:0.65rem 0.8rem;">
            <div class="dbc-top">
              <span class="dbc-name" style="font-size:0.84rem;">${esc(fam)}</span>
              <span class="dbc-pct" style="font-size:0.74rem;">${m.mastered}/${m.total}</span>
            </div>
            <div class="stacked-bar">
              <div class="seg-mastered" style="width:${m.masteredPct}%"></div>
              <div class="seg-learning" style="width:${m.learningPct}%"></div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function getQuizCandidatePool() {
    const diff = $('#quiz-difficulty').value;
    const fam = $('#quiz-family').value;
    const queue = $('#quiz-queue').value;
    const trSubtype = $('#quiz-tr-subtype').value;

    let pool = state.words.filter((w) => {
      if (diff && w['Difficulty Level'] !== diff) return false;
      if (fam && w['Emotion Family'] !== fam) return false;
      if (state.quizMode === 'ladder' && (!w['Emotion Family'] || !w['Intensity (1-5)'])) return false;
      if (state.quizMode === 'tone-register' && trSubtype === 'tone') {
        if (!['Positive', 'Negative', 'Neutral'].includes(w.Tone)) return false;
      }
      return true;
    });

    if (queue === 'unmastered') {
      pool = pool.filter((w) => getMasteryStatus(w.id) !== 'Mastered');
    } else if (queue === 'due') {
      pool = pool.filter((w) => isDue(w.id));
    } else if (queue === 'mastered') {
      pool = pool.filter((w) => getMasteryStatus(w.id) === 'Mastered');
    }

    return pool;
  }

  function updateQuizLobbyInfo() {
    $('#quiz-tr-subtype-wrap').hidden = state.quizMode !== 'tone-register';
    const pool = getQuizCandidatePool();
    const startBtn = $('#quiz-start-btn');

    if (state.quizMode === 'ladder') {
      // Count families with at least 3 distinct intensity levels (or >=3 words with >=2 intensities)
      const byFam = new Map();
      for (const w of pool) {
        if (!byFam.has(w['Emotion Family'])) byFam.set(w['Emotion Family'], []);
        byFam.get(w['Emotion Family']).push(w);
      }
      let eligibleFams = 0;
      for (const list of byFam.values()) {
        const distinctInts = new Set(list.map((w) => w['Intensity (1-5)']));
        if (list.length >= 3 && distinctInts.size >= 2) eligibleFams++;
      }
      $('#quiz-pool-info').textContent = `${pool.length} mood-tagged words across ${eligibleFams} eligible emotion ${eligibleFams === 1 ? 'family' : 'families'}.`;
      startBtn.disabled = eligibleFams === 0;
    } else {
      const due = pool.filter((w) => isDue(w.id)).length;
      $('#quiz-pool-info').textContent = `${pool.length.toLocaleString()} ${pool.length === 1 ? 'word' : 'words'} available in this deck · ${due.toLocaleString()} due for review today.`;
      startBtn.disabled = pool.length < 1;
    }
  }

  function prioritizeSRS(pool, count) {
    const queue = $('#quiz-queue').value;
    if (queue === 'all') {
      return shuffle(pool).slice(0, count);
    }
    // Overdue words first (longest overdue leading), then new words, then whatever is due soonest
    const byDue = (a, b) => getDueAt(a.id) - getDueAt(b.id);
    const seen = shuffle(pool.filter((w) => getMasteryStatus(w.id) !== 'New'));
    const due = seen.filter((w) => isDue(w.id)).sort(byDue);
    const later = seen.filter((w) => !isDue(w.id)).sort(byDue);
    const fresh = shuffle(pool.filter((w) => getMasteryStatus(w.id) === 'New'));
    return [...due, ...fresh, ...later].slice(0, count);
  }

  // True when two words are near-synonyms, so one's meaning could fairly describe the other
  function areSynonymous(a, b) {
    const sa = (a.synonymsList || []).map((s) => s.toLowerCase());
    const sb = (b.synonymsList || []).map((s) => s.toLowerCase());
    const la = a.Word.toLowerCase();
    const lb = b.Word.toLowerCase();
    return sa.includes(lb) || sb.includes(la) || sa.some((s) => sb.includes(s));
  }

  // Mode 1: Build 4-option Definition question (strictly matching POS, preferring same Theme/Family on Common/Advanced)
  function buildDefinitionQuestion(target) {
    const samePos = state.words.filter(
      (w) =>
        w.id !== target.id &&
        w.Word.toLowerCase() !== target.Word.toLowerCase() &&
        w['Part of Speech'] === target['Part of Speech'] &&
        w.Meaning.toLowerCase() !== target.Meaning.toLowerCase() &&
        !areSynonymous(w, target)
    );

    const harder = target['Difficulty Level'] !== 'Basic';
    let distractors = [];
    if (harder) {
      const closeSem = shuffle(
        samePos.filter(
          (w) =>
            (target['Emotion Family'] && w['Emotion Family'] === target['Emotion Family']) ||
            (target.Theme && w.Theme === target.Theme)
        )
      );
      distractors.push(...closeSem.slice(0, 3));
    }
    if (distractors.length < 3) {
      const usedIds = new Set(distractors.map((d) => d.id));
      const more = shuffle(samePos.filter((w) => !usedIds.has(w.id)));
      distractors.push(...more.slice(0, 3 - distractors.length));
    }
    // Safety fallback if a rare POS (like Adverb with 12 words) needs extras
    if (distractors.length < 3) {
      const usedIds = new Set([target.id, ...distractors.map((d) => d.id)]);
      const any = shuffle(state.words.filter((w) => !usedIds.has(w.id) && w._wLower !== target._wLower && !areSynonymous(w, target)));
      distractors.push(...any.slice(0, 3 - distractors.length));
    }

    const options = shuffle([
      { id: target.id, text: target.Meaning, isCorrect: true },
      ...distractors.slice(0, 3).map((d) => ({ id: d.id, text: d.Meaning, isCorrect: false })),
    ]);

    return { type: 'definition', word: target, options };
  }

  // Mode 2: Build Intensity Ladder question (alternating Order 1->5 and Pick Most Intense)
  function buildLadderQuestions(pool, count) {
    const byFam = new Map();
    for (const w of pool) {
      const f = w['Emotion Family'];
      if (!byFam.has(f)) byFam.set(f, []);
      byFam.get(f).push(w);
    }
    const validFams = Array.from(byFam.entries()).filter(([, list]) => {
      const distinctInts = new Set(list.map((w) => w['Intensity (1-5)']));
      return list.length >= 3 && distinctInts.size >= 2;
    });
    if (!validFams.length) return [];

    const questions = [];
    for (let i = 0; i < count; i++) {
      const [fam, list] = validFams[i % validFams.length];
      // Group words in family by intensity
      const byInt = new Map();
      for (const w of list) {
        const iv = w['Intensity (1-5)'];
        if (!byInt.has(iv)) byInt.set(iv, []);
        byInt.get(iv).push(w);
      }
      const ints = Array.from(byInt.keys()).sort((a, b) => a - b);

      // Prefer ordering 3-4 distinct-intensity words when >=3 distinct intensities exist
      const wantOrder = i % 2 === 0 && ints.length >= 3;
      if (wantOrder) {
        const chosenInts = shuffle(ints).slice(0, Math.min(4, ints.length)).sort((a, b) => a - b);
        const items = chosenInts.map((iv) => {
          const candidates = byInt.get(iv);
          return candidates[Math.floor(Math.random() * candidates.length)];
        });
        questions.push({
          type: 'ladder-order',
          family: fam,
          correctOrder: items, // sorted weakest -> strongest
          displayItems: shuffle(items),
          word: items[items.length - 1], // primary word for feedback/SRS
        });
      } else {
        // Pick Most Intense: 1 word from max intensity, 2-3 words from strictly lower intensities
        const maxInt = ints[ints.length - 1];
        const lowerPool = list.filter((w) => w['Intensity (1-5)'] < maxInt);
        if (lowerPool.length < 2) continue;
        const maxCandidates = byInt.get(maxInt);
        const target = maxCandidates[Math.floor(Math.random() * maxCandidates.length)];
        const others = shuffle(lowerPool).slice(0, Math.min(3, lowerPool.length));
        const options = shuffle([target, ...others]).map((w) => ({
          id: w.id,
          wordObj: w,
          isCorrect: w.id === target.id,
        }));
        questions.push({
          type: 'ladder-max',
          family: fam,
          word: target,
          options,
        });
      }
    }
    return shuffle(questions);
  }

  // Mode 3: Build Tone or Register question
  function buildToneRegisterQuestion(target, subtype, idx) {
    const canTone = ['Positive', 'Negative', 'Neutral'].includes(target.Tone);
    let askAttr = subtype;
    if (subtype === 'mixed') {
      askAttr = canTone && idx % 2 === 0 ? 'tone' : 'register';
    }
    if (askAttr === 'tone' && !canTone) askAttr = 'register';

    if (askAttr === 'tone') {
      const opts = ['Positive', 'Negative', 'Neutral'].map((t) => ({
        label: t,
        isCorrect: t === target.Tone,
      }));
      return { type: 'tone-register', attr: 'Tone', word: target, options: opts };
    } else {
      const coreRegs = ['Formal', 'Informal', 'Literary', 'Neutral'];
      const extraRegs = ['Archaic', 'Technical'];
      let chosen = coreRegs.slice();
      if (!chosen.includes(target.Register)) {
        // Replace one random non-target register with target.Register (e.g. Archaic/Technical)
        chosen = shuffle(chosen).slice(0, 3);
        chosen.push(target.Register);
      }
      const opts = shuffle(chosen).map((r) => ({
        label: r,
        isCorrect: r === target.Register,
      }));
      return { type: 'tone-register', attr: 'Register', word: target, options: opts };
    }
  }

  function startQuizSession() {
    const pool = getQuizCandidatePool();
    const length = Number($('#quiz-length').value) || 10;
    const trSubtype = $('#quiz-tr-subtype').value;

    let questions = [];
    if (state.quizMode === 'definition') {
      const picked = prioritizeSRS(pool, length);
      questions = picked.map((w) => buildDefinitionQuestion(w));
    } else if (state.quizMode === 'ladder') {
      questions = buildLadderQuestions(pool, length);
    } else {
      const picked = prioritizeSRS(pool, length);
      questions = picked.map((w, idx) => buildToneRegisterQuestion(w, trSubtype, idx));
    }

    if (!questions.length) {
      showToast('Not enough matching words for this deck configuration.');
      return;
    }

    state.quizSession = {
      mode: state.quizMode,
      questions,
      index: 0,
      score: 0,
      answered: false,
      missed: [],
      orderSelection: [],
    };

    $('#quiz-lobby').hidden = true;
    $('#quiz-summary').hidden = true;
    $('#quiz-runner').hidden = false;
    renderCurrentQuestion();
  }

  function renderCurrentQuestion() {
    const sess = state.quizSession;
    const q = sess.questions[sess.index];
    sess.answered = false;
    sess.orderSelection = [];

    const modeNames = {
      definition: 'Mode 1 · Definition Quiz',
      ladder: 'Mode 2 · Intensity Ladder',
      'tone-register': 'Mode 3 · Tone & Register',
    };
    $('#quiz-mode-pill').textContent = modeNames[sess.mode];
    $('#quiz-step-label').textContent = `${sess.index + 1} / ${sess.questions.length}`;
    $('#quiz-progress-fill').style.width = `${Math.round((sess.index / sess.questions.length) * 100)}%`;
    $('#quiz-score-pill').textContent = `${sess.score} correct`;
    $('#quiz-feedback-card').hidden = true;

    const stage = $('#quiz-stage-card');

    if (q.type === 'definition') {
      const w = q.word;
      stage.innerHTML = `
        <div class="quiz-prompt-label">Choose the matching definition</div>
        <div class="quiz-headword-row">
          <h2 class="quiz-headword">${esc(w.Word)}</h2>
          <span class="badge badge-pos">${esc(w['Part of Speech'])}</span>
          <span class="badge ${difficultyBadgeClass(w['Difficulty Level'])}">${esc(w['Difficulty Level'])}</span>
          <button type="button" class="audio-btn" data-play-word="${esc(w.id)}">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
            <span>Listen</span>
          </button>
        </div>
        <p class="quiz-subhint">${w.Theme ? `Theme: ${esc(w.Theme)}` : 'Select the best definition below (keys 1–4).'}</p>
        <div class="quiz-options">
          ${q.options
            .map((opt, idx) => `
              <button type="button" class="quiz-option-btn" data-quiz-opt="${idx}">
                <span class="opt-key">${idx + 1}</span>
                <span>${esc(opt.text)}</span>
              </button>
            `)
            .join('')}
        </div>
      `;
    } else if (q.type === 'ladder-max') {
      stage.innerHTML = `
        <div class="quiz-prompt-label">Emotion Family: ${esc(q.family)}</div>
        <div class="quiz-headword-row">
          <h2 class="quiz-headword" style="font-size:1.55rem;">Which word has the highest emotional intensity?</h2>
        </div>
        <p class="quiz-subhint">All ${q.options.length} words belong to <strong>${esc(q.family)}</strong>. Pick the strongest (closest to 5).</p>
        <div class="quiz-options">
          ${q.options
            .map((opt, idx) => `
              <button type="button" class="quiz-option-btn" data-quiz-opt="${idx}">
                <span class="opt-key">${idx + 1}</span>
                <div>
                  <strong style="font-family:var(--font-serif);font-size:1.1rem;">${esc(opt.wordObj.Word)}</strong>
                  <span class="wli-pos">${esc(opt.wordObj['Part of Speech'])}</span>
                  <div style="font-size:0.84rem;color:var(--ink-secondary);margin-top:0.15rem;">${esc(opt.wordObj.Meaning)}</div>
                </div>
              </button>
            `)
            .join('')}
        </div>
      `;
    } else if (q.type === 'ladder-order') {
      renderLadderOrderStage(q);
    } else if (q.type === 'tone-register') {
      const w = q.word;
      stage.innerHTML = `
        <div class="quiz-prompt-label">Identify the word's ${esc(q.attr)}</div>
        <div class="quiz-headword-row">
          <h2 class="quiz-headword">${esc(w.Word)}</h2>
          <span class="badge badge-pos">${esc(w['Part of Speech'])}</span>
          <button type="button" class="audio-btn" data-play-word="${esc(w.id)}">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
            <span>Listen</span>
          </button>
        </div>
        <p class="quiz-subhint">&ldquo;${esc(w.Meaning)}&rdquo;</p>
        <div class="quiz-options">
          ${q.options
            .map((opt, idx) => `
              <button type="button" class="quiz-option-btn" data-quiz-opt="${idx}">
                <span class="opt-key">${idx + 1}</span>
                <strong>${esc(opt.label)}</strong>
              </button>
            `)
            .join('')}
        </div>
      `;
    }
  }

  function renderLadderOrderStage(q) {
    const sess = state.quizSession;
    const total = q.correctOrder.length;
    const pickedIds = new Set(sess.orderSelection.map((w) => w.id));
    const slotLabels = total === 3
      ? ['1 · Weakest', '2 · Middle', '3 · Strongest']
      : ['1 · Weakest', '2 · Milder', '3 · Stronger', '4 · Strongest'];

    $('#quiz-stage-card').innerHTML = `
      <div class="quiz-prompt-label">Emotion Family: ${esc(q.family)}</div>
      <h2 class="quiz-headword" style="font-size:1.55rem;margin-bottom:0.35rem;">Order from Weakest (1) to Strongest (5)</h2>
      <p class="quiz-subhint">Tap the words below in ascending order of intensity. Tap a placed slot to remove it.</p>

      <div class="order-slots">
        ${slotLabels
          .map((lbl, idx) => {
            const placed = sess.orderSelection[idx];
            return `
              <div class="order-slot ${placed ? 'filled' : ''}" data-unpick-slot="${idx}">
                <span class="order-slot-rank">${lbl}</span>
                <span class="order-slot-word">${placed ? esc(placed.Word) : '<span style="color:var(--ink-muted);font-family:var(--font-sans);font-size:0.82rem;font-weight:400;">Tap word…</span>'}</span>
              </div>
            `;
          })
          .join('')}
      </div>

      <div class="order-pool">
        ${q.displayItems
          .map((w) => {
            const isPicked = pickedIds.has(w.id);
            return `
              <button type="button" class="order-pick-btn ${isPicked ? 'picked' : ''}" data-pick-order="${esc(w.id)}" ${isPicked || sess.answered ? 'disabled' : ''}>
                <strong style="font-family:var(--font-serif);font-size:1.08rem;">${esc(w.Word)}</strong>
                <span style="font-size:0.8rem;color:var(--ink-secondary);">${esc(w.Meaning)}</span>
              </button>
            `;
          })
          .join('')}
      </div>

      <div class="order-actions">
        <button type="button" class="ghost-btn" id="order-clear-btn" ${sess.orderSelection.length === 0 || sess.answered ? 'disabled' : ''}>Clear Order</button>
        <button type="button" class="primary-btn" id="order-submit-btn" ${sess.orderSelection.length < total || sess.answered ? 'disabled' : ''}>Check Order</button>
      </div>
    `;
  }

  function handleOptionAnswer(optIndex) {
    const sess = state.quizSession;
    if (!sess || sess.answered) return;
    const q = sess.questions[sess.index];
    const opt = q.options[optIndex];
    if (!opt) return;

    sess.answered = true;
    const isCorrect = Boolean(opt.isCorrect);
    if (isCorrect) {
      sess.score++;
    } else {
      sess.missed.push(q.word);
    }

    // Update SRS mastery
    recordAnswer(q.word.id, isCorrect);

    // Highlight buttons green/red immediately
    $$('.quiz-option-btn').forEach((btn, idx) => {
      btn.disabled = true;
      if (q.options[idx].isCorrect) {
        btn.classList.add('correct');
      } else if (idx === optIndex) {
        btn.classList.add('wrong');
      }
    });

    $('#quiz-score-pill').textContent = `${sess.score} correct`;
    renderInstantFeedback(q, isCorrect);
  }

  function handleOrderSubmit() {
    const sess = state.quizSession;
    if (!sess || sess.answered) return;
    const q = sess.questions[sess.index];
    if (sess.orderSelection.length !== q.correctOrder.length) return;

    sess.answered = true;
    const isCorrect = sess.orderSelection.every(
      (w, idx) => w['Intensity (1-5)'] === q.correctOrder[idx]['Intensity (1-5)']
    );
    if (isCorrect) {
      sess.score++;
    }

    // Score each word on its own placement, so correctly placed words keep their streak
    sess.orderSelection.forEach((w, idx) => {
      const placedRight = w['Intensity (1-5)'] === q.correctOrder[idx]['Intensity (1-5)'];
      recordAnswer(w.id, placedRight);
      if (!placedRight) sess.missed.push(w);
    });

    renderLadderOrderStage(q);
    $('#quiz-score-pill').textContent = `${sess.score} correct`;
    renderInstantFeedback(q, isCorrect);
  }

  function renderInstantFeedback(q, isCorrect) {
    const sess = state.quizSession;
    const isLast = sess.index === sess.questions.length - 1;
    const w = q.word;
    const status = getMasteryStatus(w.id);

    const card = $('#quiz-feedback-card');
    card.hidden = false;
    card.className = `feedback-card ${isCorrect ? 'is-correct' : 'is-wrong'}`;

    let ladderSection = '';
    if (q.type === 'ladder-order' || q.type === 'ladder-max') {
      const sortedItems = q.type === 'ladder-order'
        ? q.correctOrder
        : q.options.map((o) => o.wordObj).sort((a, b) => a['Intensity (1-5)'] - b['Intensity (1-5)']);
      ladderSection = `
        <div style="margin-bottom:1rem;">
          <div class="wc-section-title">Intensity Ladder (${esc(q.family)})</div>
          <div class="ladder-reveal-list">
            ${sortedItems
              .map((item) => `
                <div class="ladder-reveal-item">
                  <div>
                    <strong style="font-family:var(--font-serif);font-size:1.05rem;">${esc(item.Word)}</strong>
                    ${item.ipa ? `<span class="wc-ipa" style="margin-left:0.4rem;font-size:0.78rem;">${esc(item.ipa)}</span>` : ''}
                    ${item['Shade of Meaning'] ? `<span class="badge badge-shade" style="margin-left:0.45rem;">${esc(item['Shade of Meaning'])}</span>` : ''}
                  </div>
                  <div style="font-size:0.82rem;font-weight:700;">
                    Intensity ${item['Intensity (1-5)']}/5 ${renderIntensityPips(item['Intensity (1-5)'])}
                  </div>
                </div>
              `)
              .join('')}
          </div>
        </div>
      `;
    }

    const fitting = (w.examples || []).filter((ex) => !ex.offPos);
    const exList = (fitting.length ? fitting : w.examples || []).slice(0, 2);
    const examplesHTML = exList.length
      ? `<div class="examples-list" style="margin-top:0.75rem;">
          ${exList
            .map((ex) => `
              <blockquote class="example-quote ${ex.isDickens ? 'is-dickens' : ''}" style="padding:0.7rem 0.95rem;">
                <p class="example-text" style="font-size:0.94rem;">${ex.isOriginal ? highlightWordInSentence(ex.text, w.Word) : `&ldquo;${highlightWordInSentence(toInnerQuotes(ex.text), w.Word)}&rdquo;`}</p>
                <footer class="example-attrib">${ex.isOriginal ? 'Example sentence written for Lexicon' : ex.isDickens ? `&mdash; <span class="dickens-tag">Charles Dickens</span> <em>${esc(ex.book)}</em>` : `&mdash; ${esc(ex.source)}`}</footer>
              </blockquote>
            `)
            .join('')}
        </div>`
      : '';

    card.innerHTML = `
      <div class="feedback-banner">
        <div class="feedback-verdict">
          <span>${isCorrect ? '&#10003; Correct!' : '&#10007; Not quite'}</span>
          <span class="badge ${status === 'Mastered' ? 'badge-mastery-mastered' : 'badge-mastery-learning'}">${esc(status)}</span>
          <span style="font-size:0.78rem;font-weight:500;color:var(--ink-muted);">${esc(describeNextReview(w.id))}</span>
        </div>
        <button type="button" class="primary-btn" id="quiz-next-btn">${isLast ? 'View Summary &rarr;' : 'Next Question &rarr;'}</button>
      </div>

      ${ladderSection}

      <div style="display:flex;align-items:baseline;gap:0.65rem;flex-wrap:wrap;">
        <strong style="font-family:var(--font-serif);font-size:1.35rem;">${esc(w.Word)}</strong>
        ${w.ipa ? `<span class="wc-ipa">${esc(w.ipa)}</span>` : ''}
        <button type="button" class="audio-btn" data-play-word="${esc(w.id)}">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
          <span>Listen</span>
        </button>
      </div>

      <div class="badge-row" style="margin:0.6rem 0;">
        <span class="badge badge-pos">${esc(w['Part of Speech'])}</span>
        <span class="badge ${toneBadgeClass(w.Tone)}">Tone: ${esc(w.Tone)}</span>
        <span class="badge badge-register">${esc(w.Register)}</span>
        ${w['Shade of Meaning'] ? `<span class="badge badge-shade">${esc(w['Shade of Meaning'])}</span>` : ''}
      </div>

      <p style="font-family:var(--font-serif);font-size:1.08rem;margin:0.5rem 0;">${esc(w.Meaning)}</p>

      ${w.synonymsList && w.synonymsList.length ? `<div style="font-size:0.84rem;color:var(--ink-secondary);margin-top:0.4rem;"><strong>Synonyms:</strong> ${esc(w.synonymsList.join(', '))}</div>` : ''}

      ${examplesHTML}
    `;

    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function advanceQuiz() {
    const sess = state.quizSession;
    if (!sess) return;
    if (sess.index + 1 < sess.questions.length) {
      sess.index++;
      renderCurrentQuestion();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      renderQuizSummary();
    }
  }

  function renderQuizSummary() {
    const sess = state.quizSession;
    sess.missed = [...new Map(sess.missed.map((w) => [w.id, w])).values()];
    const pct = Math.round((sess.score / sess.questions.length) * 100);
    $('#quiz-runner').hidden = true;
    const sumEl = $('#quiz-summary');
    sumEl.hidden = false;

    const missedHTML = sess.missed.length
      ? `<div class="summary-missed-list">
          <div class="wc-section-title">Words to Review (${sess.missed.length})</div>
          ${sess.missed
            .map((w) => `
              <div class="ladder-reveal-item">
                <div>
                  <strong style="font-family:var(--font-serif);font-size:1.05rem;">${esc(w.Word)}</strong>
                  <span class="wli-pos">${esc(w['Part of Speech'])}</span>
                  <div style="font-size:0.82rem;color:var(--ink-secondary);">${esc(w.Meaning)}</div>
                </div>
                <button type="button" class="text-link-btn" data-open-modal="${esc(w.id)}">Inspect &rarr;</button>
              </div>
            `)
            .join('')}
        </div>`
      : '<p style="color:var(--sage);font-weight:600;margin-top:1rem;">Flawless session! Every single answer was correct.</p>';

    sumEl.innerHTML = `
      <div class="summary-card">
        <div class="quiz-prompt-label">Session Complete</div>
        <div class="summary-score">${sess.score} / ${sess.questions.length}</div>
        <p style="color:var(--ink-secondary);margin:0;">${pct}% accuracy &middot; Mastery streaks updated offline</p>
        ${missedHTML}
        <div class="summary-actions">
          <button type="button" class="primary-btn" id="quiz-again-btn">Practice Another Set</button>
          <button type="button" class="ghost-btn" id="quiz-back-lobby-btn">Back to Decks</button>
        </div>
      </div>
    `;

    renderQuizMasteryBars();
  }

  function exitQuizToLobby() {
    state.quizSession = null;
    $('#quiz-runner').hidden = true;
    $('#quiz-summary').hidden = true;
    $('#quiz-lobby').hidden = false;
    renderQuizMasteryBars();
    updateQuizLobbyInfo();
  }

  // ------------------------------------------------------------------------
  // VIEW 5: Settings, Theme & JSON Export/Import Backup
  // ------------------------------------------------------------------------

  function applyTheme(themeName) {
    document.documentElement.setAttribute('data-theme', themeName);
    $$('#theme-selector .pill-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.theme === themeName);
    });
  }

  function renderSettingsView() {
    const overall = computeGroupMastery(state.words);
    $('#settings-mastery-stats').innerHTML = `
      <div class="stat-box">
        <div class="stat-num" style="color:var(--sage);">${overall.mastered}</div>
        <div class="stat-lbl">Mastered</div>
      </div>
      <div class="stat-box">
        <div class="stat-num" style="color:var(--amber);">${overall.learning}</div>
        <div class="stat-lbl">Learning</div>
      </div>
      <div class="stat-box">
        <div class="stat-num">${overall.fresh}</div>
        <div class="stat-lbl">New</div>
      </div>
    `;

    $('#setting-streak-threshold').value = String(state.settings.masteryThreshold);
    $('#setting-tts-rate').value = String(state.settings.ttsRate);
    $('#setting-rate-label').textContent = `${state.settings.ttsRate}x`;
    $('#setting-gemini-key').value = state.settings.geminiApiKey || '';
    applyTheme(state.settings.theme);
    renderCustomWordsList();

    const dickensTotal = state.words.filter((w) => w._hasDickens).length;
    const moodTotal = state.words.filter((w) => w['Emotion Family']).length;
    const ipaTotal = state.words.filter((w) => w.ipa).length;
    const twoExTotal = state.words.filter((w) => (w.examples || []).length >= 2).length;

    $('#settings-dataset-meta').innerHTML = `
      <div class="stat-box"><div class="stat-num">${state.words.length.toLocaleString()}</div><div class="stat-lbl">Total Words</div></div>
      <div class="stat-box"><div class="stat-num">${moodTotal.toLocaleString()}</div><div class="stat-lbl">Emotion Ladders</div></div>
      <div class="stat-box"><div class="stat-num">${dickensTotal.toLocaleString()}</div><div class="stat-lbl">Dickens Quotes</div></div>
      <div class="stat-box"><div class="stat-num">${ipaTotal.toLocaleString()}</div><div class="stat-lbl">IPA Phonetics</div></div>
      <div class="stat-box"><div class="stat-num">${twoExTotal.toLocaleString()}</div><div class="stat-lbl">&ge; 2 Examples</div></div>
    `;
  }

  // ------------------------------------------------------------------------
  // One-Word Wi-Fi Auto-Fill & Local 1,749-Word Mood Classifier
  // ------------------------------------------------------------------------

  function capitalizeFirst(s) {
    if (!s) return '';
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  function normalizePOS(raw) {
    const p = (raw || '').toLowerCase().trim();
    if (p.startsWith('adj')) return 'Adjective';
    if (p.startsWith('adv')) return 'Adverb';
    if (p.startsWith('v')) return 'Verb';
    if (p.startsWith('n')) return 'Noun';
    return 'Adjective';
  }

  function cleanWikiTextJS(raw) {
    return String(raw || '')
      .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, '$1')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/'''|''/g, '')
      .replace(/\{\{\.\.\.\}\}/g, '…')
      .replace(/\{\{(?:w|m|l|mention|link)\|[^|}]*\|([^|}]+)(?:\|[^}]*)?\}\}/g, '$1')
      .replace(/\{\{(?:w|gloss|q|i)\|([^|}]+)(?:\|[^}]*)?\}\}/g, '$1')
      .replace(/\{\{[^{}]*\}\}/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .replace(/\s+([.,;:!?])/g, '$1')
      .trim();
  }

  function parseWiktionaryClient(wikitext) {
    const out = { ipa: '', register: '', examples: [] };
    if (!wikitext) return out;
    const mEn = wikitext.match(/^==\s*English\s*==\s*$/m);
    if (!mEn) return out;
    let enSec = wikitext.slice(mEn.index + mEn[0].length);
    const mNext = enSec.match(/^==[^=].*?==\s*$/m);
    if (mNext) enSec = enSec.slice(0, mNext.index);

    // IPA
    const ipaRe = /\{\{\s*IPA\s*\|en\|([^}]+)\}\}/gi;
    let m;
    while ((m = ipaRe.exec(enSec)) !== null) {
      const parts = m[1].split('|').map((x) => x.trim()).filter((x) => !x.includes('='));
      const valid = parts.find((p) => (p.startsWith('/') || p.startsWith('[')) && p.length > 3 && !p.endsWith('-/'));
      if (valid) {
        out.ipa = valid;
        if (/US|GA|GenAm/i.test(m[1])) break;
      }
    }

    // Usage register labels from {{lb|en|...}}
    const lbMatch = enSec.match(/\{\{\s*(?:lb|label|tlb)\s*\|en\|([^}]+)\}\}/i);
    if (lbMatch) {
      const lbl = lbMatch[1].toLowerCase();
      if (lbl.includes('archaic') || lbl.includes('obsolete') || lbl.includes('dated')) out.register = 'Archaic';
      else if (lbl.includes('literary') || lbl.includes('poetic')) out.register = 'Literary';
      else if (lbl.includes('formal')) out.register = 'Formal';
      else if (lbl.includes('informal') || lbl.includes('colloquial') || lbl.includes('slang')) out.register = 'Informal';
      else if (lbl.includes('technical') || lbl.includes('medicine') || lbl.includes('law') || lbl.includes('biology')) out.register = 'Technical';
    }

    const seen = new Set();
    // Attributed quotes {{quote-book|en|...}} etc.
    const qRe = /\{\{\s*quote-(?:book|journal|news|magazine|web|text)\s*\|en\|([^}]+(?:\{\{[^}]*\}\}[^}]*)*)\}\}/gi;
    while ((m = qRe.exec(enSec)) !== null && out.examples.length < 3) {
      const body = m[1];
      const kv = {};
      for (const seg of body.split('|')) {
        const eq = seg.indexOf('=');
        if (eq > 0 && !seg.slice(0, eq).includes('{{')) {
          kv[seg.slice(0, eq).trim().toLowerCase()] = seg.slice(eq + 1).trim();
        }
      }
      const passage = cleanWikiTextJS(kv.passage || kv.text || '');
      if (passage.length >= 28 && passage.length <= 290 && !passage.includes('{{') && !seen.has(passage)) {
        seen.add(passage);
        const author = cleanWikiTextJS(kv.author || kv.last || '');
        const book = cleanWikiTextJS(kv.title || kv.work || kv.journal || kv.magazine || kv.newspaper || '');
        const year = cleanWikiTextJS(kv.year || '').slice(0, 4);
        const src = author && book
          ? `${author}, ${book}${year ? ` (${year})` : ''}`
          : book || author || 'Wiktionary Literary Citation';
        out.examples.push({ text: passage, author, book, source: src, isDickens: false });
      }
    }

    // Usage examples {{ux|en|...}} / {{uxi|en|...}}
    const uxRe = /\{\{\s*(?:ux|uxi|usex)\s*\|en\|([^|}]+)/gi;
    while ((m = uxRe.exec(enSec)) !== null && out.examples.length < 4) {
      const sent = cleanWikiTextJS(m[1]);
      if (sent.length >= 22 && sent.length <= 260 && !sent.includes('{{') && !seen.has(sent)) {
        seen.add(sent);
        out.examples.push({ text: sent, author: '', book: '', source: 'Wiktionary Usage Example', isDickens: false });
      }
    }
    return out;
  }

  function pickTopWeighted(map, fallback) {
    let best = fallback;
    let bestScore = -1;
    for (const [k, v] of map.entries()) {
      if (k && v > bestScore) {
        bestScore = v;
        best = k;
      }
    }
    return { value: best, score: bestScore };
  }

  const EMOTION_FAMILY_SEEDS = {
    'Anger & Hostility': ['anger', 'angry', 'wrath', 'fury', 'furious', 'rage', 'irate', 'livid', 'hostil', 'irritat', 'resent', 'scold', 'bitter', 'quarrel', 'combative', 'enrag', 'outrag', 'indign', 'malic', 'spite', 'fierce', 'violent', 'venge', 'temper', 'annoy', 'provok'],
    'Sorrow & Grief': ['sorrow', 'grief', 'griev', 'mourn', 'lament', 'sad', 'weep', 'tearful', 'heartbreak', 'bereav', 'bereft', 'funeral', 'woeful', 'deject', 'forlorn', 'tragic', 'pity', 'elegy', 'misery', 'unhappy', 'loss'],
    'Gloom & Despair': ['gloom', 'despair', 'bleak', 'dismal', 'hopeless', 'dreary', 'melanchol', 'despond', 'ruin', 'decay', 'grim', 'somber', 'sombre', 'morose', 'futile', 'dark', 'wretched', 'barren'],
    'Fear & Anxiety': ['fear', 'afraid', 'anxiet', 'anxious', 'dread', 'terror', 'fright', 'panic', 'nervous', 'apprehens', 'timid', 'coward', 'intimidat', 'threat', 'alarm', 'uneas', 'wary', 'cautious', 'ominous', 'peril', 'horror', 'agitat'],
    'Joy & Cheer': ['joy', 'happy', 'happi', 'cheer', 'merry', 'mirth', 'delight', 'bliss', 'jubil', 'elat', 'festiv', 'playful', 'laugh', 'chuckl', 'jovial', 'gleeful', 'optimist', 'radiant', 'triumph', 'ecsta'],
    'Excitement & Zeal': ['excit', 'zeal', 'eager', 'enthusias', 'passion', 'ardor', 'ardent', 'fervor', 'fervid', 'energetic', 'vigorous', 'frantic', 'bold', 'daring', 'fearless', 'impulsiv', 'thrill', 'intense'],
    'Calm & Contentment': ['calm', 'serene', 'serenit', 'peace', 'tranquil', 'placid', 'sooth', 'pacif', 'appeas', 'compos', 'quiet', 'still', 'gentle', 'rest', 'content', 'mild', 'harmon', 'equanim', 'idyll'],
    'Tiredness & Apathy': ['tired', 'weary', 'weari', 'apathy', 'apathet', 'indifferen', 'letharg', 'sluggish', 'drowsy', 'sleep', 'dull', 'boring', 'tedious', 'monoton', 'lazy', 'indolent', 'listless', 'exhaust', 'lifeless', 'bland', 'trite', 'stale', 'unorigin'],
    'Love & Warmth': ['love', 'warm', 'affection', 'fond', 'kind', 'tender', 'friendly', 'amiable', 'genial', 'generos', 'generous', 'compassion', 'devot', 'admir', 'prais', 'infatuat', 'charm', 'cherish', 'sympath'],
    'Disgust & Contempt': ['disgust', 'contempt', 'scorn', 'loath', 'detest', 'abhor', 'repuls', 'revolting', 'filth', 'squalid', 'stink', 'foul', 'vile', 'mock', 'ridicul', 'sarcas', 'derid', 'disparage', 'belittle', 'rude', 'coarse', 'odious'],
    'Shame & Guilt': ['shame', 'guilt', 'remorse', 'penitent', 'contrit', 'embarrass', 'humiliat', 'disgrace', 'dishonor', 'servile', 'grovel', 'submiss', 'shy', 'modest', 'awkward', 'regret', 'infamy', 'stigma'],
    'Pride & Arrogance': ['pride', 'proud', 'arrogant', 'arrogance', 'haughty', 'conceit', 'vain', 'vanity', 'boast', 'pompous', 'smug', 'hubris', 'domineer', 'imperious', 'insolent', 'brazen', 'shameless', 'supercilious', 'showy', 'pretent'],
    'Longing & Desire': ['longing', 'desire', 'yearn', 'crave', 'greed', 'avaric', 'covet', 'lust', 'hungry', 'hunger', 'voracious', 'insatiable', 'obsess', 'pleasure', 'sensual', 'indulge', 'stingy', 'miser'],
    'Wonder & Awe': ['wonder', 'awe', 'amaze', 'astonish', 'marvel', 'sublime', 'majestic', 'splendid', 'dazzl', 'magnificent', 'spellbound', 'uncanny', 'mysteri', 'extraordinar', 'stagger', 'reveren'],
    'Confusion & Doubt': ['confus', 'doubt', 'perplex', 'baffle', 'uncertain', 'ambivalen', 'ambigu', 'hesitat', 'waver', 'indecis', 'puzzle', 'riddle', 'skeptic', 'suspici', 'mysteri', 'tangled', 'murky', 'incoherent'],
    'Envy & Resentment': ['envy', 'enviou', 'jealous', 'begrudge', 'grudg', 'rival', 'covet', 'invidious'],
  };

  const POSITIVE_FAMILIES = new Set(['Joy & Cheer', 'Excitement & Zeal', 'Calm & Contentment', 'Love & Warmth', 'Wonder & Awe']);
  const NEGATIVE_FAMILIES = new Set(['Anger & Hostility', 'Sorrow & Grief', 'Gloom & Despair', 'Fear & Anxiety', 'Tiredness & Apathy', 'Disgust & Contempt', 'Shame & Guilt', 'Pride & Arrogance', 'Envy & Resentment']);
  const HIGH_ENERGY_FAMILIES = new Set(['Anger & Hostility', 'Excitement & Zeal', 'Joy & Cheer']);

  function classifyWithLocalBrain(word, pos, meaning, synonyms, antonyms, relatedWords, freqPerMillion, wiktRegister) {
    // Score every existing tagged word in our 1,749-word library as nearest neighbors
    const synSet = new Set(synonyms.map((s) => s.toLowerCase()));
    const relSet = new Set((relatedWords || []).map((s) => s.toLowerCase()));
    const antSet = new Set(antonyms.map((a) => a.toLowerCase()));
    const stopWords = new Set(['the', 'and', 'for', 'with', 'that', 'from', 'into', 'very', 'more', 'most', 'being', 'having', 'marked', 'showing', 'causing', 'state', 'quality', 'person', 'something', 'someone', 'make', 'act', 'manner', 'feeling', 'relating', 'great', 'full', 'possessed']);
    const defTokens = new Set(
      (meaning || '')
        .toLowerCase()
        .replace(/[^a-z\s]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !stopWords.has(t))
    );

    const neighbors = [];
    for (const w of state.words) {
      let score = 0;
      if (synSet.has(w._wLower)) score += 12;
      if (relSet.has(w._wLower)) score += 8;
      for (const ws of (w.synonymsList || [])) {
        const wsl = ws.toLowerCase();
        if (synSet.has(wsl)) score += 5;
        else if (relSet.has(wsl)) score += 2.5;
      }
      for (const wa of (w.antonymsList || [])) {
        if (antSet.has(wa.toLowerCase())) score += 3;
      }
      if (defTokens.size) {
        let overlap = 0;
        for (const tok of defTokens) {
          if (w._meaningLower.includes(tok) || (w._shadeLower && w._shadeLower.includes(tok))) overlap++;
        }
        score += overlap * 3;
      }
      if (score >= 4) {
        if (w['Part of Speech'] === pos) score += 1.5;
        neighbors.push({ w, score });
      }
    }
    neighbors.sort((a, b) => b.score - a.score);
    const top = neighbors.slice(0, 10);

    const themeVotes = new Map();
    const appVotes = new Map();
    const toneVotes = new Map();
    const regVotes = new Map();
    const famVotes = new Map();
    const energyVotes = new Map();
    const durVotes = new Map();
    let intWeightedSum = 0;
    let intWeightTotal = 0;
    let moodWeight = 0;
    let totalWeight = 0;

    for (const { w, score } of top) {
      totalWeight += score;
      if (w.Theme) themeVotes.set(w.Theme, (themeVotes.get(w.Theme) || 0) + score);
      if (w.Application) appVotes.set(w.Application.split('/')[0], (appVotes.get(w.Application.split('/')[0]) || 0) + score);
      if (['Positive', 'Negative', 'Neutral'].includes(w.Tone)) {
        toneVotes.set(w.Tone, (toneVotes.get(w.Tone) || 0) + score);
      }
      if (w.Register) regVotes.set(w.Register, (regVotes.get(w.Register) || 0) + score);
      if (w['Emotion Family']) {
        moodWeight += score;
        famVotes.set(w['Emotion Family'], (famVotes.get(w['Emotion Family']) || 0) + score);
        if (w['Intensity (1-5)']) {
          intWeightedSum += w['Intensity (1-5)'] * score;
          intWeightTotal += score;
        }
        if (w.Energy) energyVotes.set(w.Energy, (energyVotes.get(w.Energy) || 0) + score);
        if (w.Duration) durVotes.set(w.Duration, (durVotes.get(w.Duration) || 0) + score);
      }
    }

    // Seed-keyword scoring across word + meaning + synonyms + related words so common emotion terms always classify
    const signalText = [word, meaning, ...synonyms, ...(relatedWords || []).slice(0, 8)].join(' ').toLowerCase();
    let seedBestFam = '';
    let seedBestScore = 0;
    for (const [fam, stems] of Object.entries(EMOTION_FAMILY_SEEDS)) {
      let hits = 0;
      for (const st of stems) {
        if (signalText.includes(st)) hits++;
      }
      if (hits > 0) {
        const boost = hits * 10;
        famVotes.set(fam, (famVotes.get(fam) || 0) + boost);
        if (boost > seedBestScore) {
          seedBestScore = boost;
          seedBestFam = fam;
        }
      }
    }

    // Difficulty from Datamuse word frequency (occurrences per million words)
    let difficulty = 'Common';
    if (typeof freqPerMillion === 'number' && !Number.isNaN(freqPerMillion)) {
      if (freqPerMillion >= 7.0) difficulty = 'Basic';
      else if (freqPerMillion >= 1.1) difficulty = 'Common';
      else difficulty = 'Advanced';
    } else if (word.length >= 10) {
      difficulty = 'Advanced';
    }

    const hasStrongMood = (totalWeight > 0 && moodWeight / totalWeight >= 0.38) || seedBestScore >= 10;
    let emotionFamily = '';
    let intensity = null;
    let energy = '';
    let duration = '';
    let shade = '';

    if (hasStrongMood) {
      emotionFamily = pickTopWeighted(famVotes, seedBestFam).value;
      if (emotionFamily) {
        const baseInt = intWeightTotal > 0 ? Math.round(intWeightedSum / intWeightTotal) : 3;
        const intenseCues = /\b(very|great|extreme|intense|utter|deep|violent|fierce|total|overwhelming|furious)\b/i.test(meaning || '');
        const mildCues = /\b(slight|mild|faint|little|gently|lightly)\b/i.test(meaning || '');
        intensity = Math.max(1, Math.min(5, intenseCues ? Math.max(baseInt, 4) : mildCues ? Math.min(baseInt, 2) : baseInt));
        energy = pickTopWeighted(energyVotes, HIGH_ENERGY_FAMILIES.has(emotionFamily) ? 'High' : 'Low').value;
        duration = pickTopWeighted(durVotes, pos === 'Verb' ? 'Moment' : 'State / mood').value;
        const shortDef = (meaning || '').split(/[;.]/)[0].replace(/^(to |a |an |the |being |characterized by |having |marked by |possessed of |full of )/i, '').trim();
        shade = shortDef.split(/\s+/).slice(0, 5).join(' ').toLowerCase();
      }
    }

    let tone = pickTopWeighted(toneVotes, '').value;
    if (!tone || (tone === 'Neutral' && emotionFamily)) {
      if (NEGATIVE_FAMILIES.has(emotionFamily)) tone = 'Negative';
      else if (POSITIVE_FAMILIES.has(emotionFamily)) tone = 'Positive';
      else tone = tone || 'Neutral';
    }

    const theme = pickTopWeighted(themeVotes, emotionFamily ? 'Emotion & Mood' : 'Quality & Judgement').value;
    const application = pickTopWeighted(appVotes, emotionFamily ? 'Feeling' : (pos === 'Adjective' ? 'Person' : 'Idea')).value;
    const register = wiktRegister || pickTopWeighted(regVotes, difficulty === 'Advanced' ? 'Formal' : 'Neutral').value;

    return {
      Theme: theme,
      Application: application,
      Tone: tone,
      'Difficulty Level': difficulty,
      Register: register,
      'Emotion Family': emotionFamily,
      'Intensity (1-5)': intensity,
      Energy: energy,
      Duration: duration,
      'Shade of Meaning': shade,
    };
  }

  async function refineWithGemini(word, pos, meaning, synonyms, apiKey) {
    if (!apiKey) return null;
    try {
      const prompt = `Classify the English literary word "${word}" (${pos}: "${meaning}", synonyms: ${synonyms.join(', ')}) for a writer's dictionary. Return ONLY valid JSON with exact keys:
{
  "Meaning": "concise clear dictionary definition (under 14 words)",
  "Theme": one of ${JSON.stringify(THEMES_LIST)},
  "Application": one of ["Person","Idea","Object","Feeling"],
  "Tone": one of ["Positive","Negative","Neutral"],
  "Difficulty Level": one of ["Basic","Common","Advanced"],
  "Register": one of ["Literary","Formal","Neutral","Informal","Archaic","Technical"],
  "Emotion Family": one of ${JSON.stringify(['', ...EMOTION_FAMILIES_ORDER])} (use "" if word has no emotional charge),
  "Intensity (1-5)": integer 1-5 if Emotion Family is non-empty else null,
  "Energy": "Low" or "High" if Emotion Family is non-empty else "",
  "Duration": one of ["Moment","State / mood","Trait"] if Emotion Family is non-empty else "",
  "Shade of Meaning": "2 to 5 lowercase words distinguishing it from near-synonyms (or empty string if no Emotion Family)"
}`;
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
          }),
        }
      );
      if (!res.ok) return null;
      const data = await res.json();
      const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!txt) return null;
      const parsed = JSON.parse(txt);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function extractWikisourceExamples(searchData, targetWord) {
    const out = [];
    const hits = searchData?.query?.search || [];
    const wl = targetWord.toLowerCase();
    const wordRe = new RegExp(`\\b${wl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[a-z]*\\b`, 'i');
    const skipTitleRe = /\b(dictionary|glossary|lexicon|encyclop|index|concordance|vocabulary|grammar|etymolog|bible|hymn|psalm)\b/i;

    for (const h of hits) {
      if (out.length >= 2) break;
      const title = (h.title || '').trim();
      if (!title || skipTitleRe.test(title)) continue;
      // Decode HTML entities and strip snippet highlight spans
      const tmp = document.createElement('textarea');
      tmp.innerHTML = String(h.snippet || '').replace(/<[^>]+>/g, '');
      const plain = tmp.value.replace(/[\u200B\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
      // Pull a clean sentence containing the target word
      const parts = plain.split(/(?<=[.!?])\s+/);
      let picked = parts.find((s) => wordRe.test(s) && s.length >= 35 && s.length <= 240 && /^[A-Z"“‘]/.test(s) && /[.!?"”’]$/.test(s));
      if (!picked && wordRe.test(plain) && plain.length >= 45) {
        const clean = plain.replace(/^[^A-Za-z"“]+/, '').trim();
        picked = clean.length > 220 ? clean.slice(0, 217).trim() + '…' : clean;
        if (!/[.!?"”’…]$/.test(picked)) picked += '…';
      }
      if (!picked) continue;
      const bookTitle = title.split('/')[0].trim();
      if (out.some((x) => x.book === bookTitle)) continue;
      out.push({
        text: picked,
        author: '',
        book: bookTitle,
        source: `${bookTitle} (Wikisource)`,
        isDickens: false,
      });
    }
    return out;
  }

  async function fetchWordEntourage(rawWord) {
    const cleanWord = rawWord.trim();
    const wl = cleanWord.toLowerCase();
    const enc = encodeURIComponent(wl);

    const [dictRes, wiktRes, dmInfoRes, dmSynRes, dmMlRes, dmAntRes, wsRes] = await Promise.allSettled([
      fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${enc}`).then((r) => (r.ok ? r.json() : null)),
      fetch(`https://en.wiktionary.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&titles=${enc}&redirects=1&format=json&origin=*`).then((r) => (r.ok ? r.json() : null)),
      fetch(`https://api.datamuse.com/words?sp=${enc}&md=f,d,p&max=1`).then((r) => (r.ok ? r.json() : null)),
      fetch(`https://api.datamuse.com/words?rel_syn=${enc}&max=6`).then((r) => (r.ok ? r.json() : null)),
      fetch(`https://api.datamuse.com/words?ml=${enc}&max=16`).then((r) => (r.ok ? r.json() : null)),
      fetch(`https://api.datamuse.com/words?rel_ant=${enc}&max=5`).then((r) => (r.ok ? r.json() : null)),
      fetch(`https://en.wikisource.org/w/api.php?action=query&list=search&srsearch=${enc}&srlimit=10&srnamespace=0&format=json&origin=*`).then((r) => (r.ok ? r.json() : null)),
    ]);

    let meaning = '';
    let pos = '';
    let ipa = '';
    const synSet = new Set();
    const antSet = new Set();
    const relatedWords = [];
    const examples = [];
    const seenEx = new Set();

    // 1. Parse Free Dictionary API
    const dictData = dictRes.status === 'fulfilled' ? dictRes.value : null;
    if (Array.isArray(dictData) && dictData.length) {
      for (const item of dictData) {
        if (!ipa && item.phonetic && item.phonetic.length > 3) ipa = item.phonetic.trim();
        for (const ph of (item.phonetics || [])) {
          if (!ipa && ph.text && ph.text.length > 3 && !ph.text.endsWith('-/')) ipa = ph.text.trim();
        }
        for (const m of (item.meanings || [])) {
          if (!pos && m.partOfSpeech) pos = normalizePOS(m.partOfSpeech);
          for (const s of (m.synonyms || [])) synSet.add(capitalizeFirst(s));
          for (const a of (m.antonyms || [])) antSet.add(capitalizeFirst(a));
          for (const d of (m.definitions || [])) {
            if (!meaning && d.definition) meaning = d.definition.trim();
            if (d.example && d.example.length >= 18 && !seenEx.has(d.example) && examples.length < 3) {
              seenEx.add(d.example);
              examples.push({ text: d.example.trim(), author: '', book: '', source: 'Free Dictionary API', isDickens: false });
            }
          }
        }
      }
    }

    // 2. Parse Wiktionary API (IPA, Register, Literary Quotations & Usage Examples)
    let wiktRegister = '';
    const wiktData = wiktRes.status === 'fulfilled' ? wiktRes.value : null;
    if (wiktData?.query?.pages) {
      const page = Object.values(wiktData.query.pages)[0];
      const wikitext = page?.revisions?.[0]?.slots?.main?.['*'] || '';
      if (wikitext) {
        const parsed = parseWiktionaryClient(wikitext);
        if (parsed.ipa) ipa = parsed.ipa;
        if (parsed.register) wiktRegister = parsed.register;
        for (const ex of parsed.examples) {
          if (!seenEx.has(ex.text) && examples.length < 3) {
            seenEx.add(ex.text);
            examples.unshift(ex);
          }
        }
      }
    }

    // 3. Parse Datamuse (Frequency score + synonyms + means-like semantic neighbors + antonyms)
    let freqPerMillion = null;
    const dmInfo = dmInfoRes.status === 'fulfilled' ? dmInfoRes.value : null;
    if (Array.isArray(dmInfo) && dmInfo.length) {
      const hit = dmInfo[0];
      for (const tag of (hit.tags || [])) {
        if (tag.startsWith('f:')) freqPerMillion = parseFloat(tag.slice(2));
        if (!pos && ['n', 'v', 'adj', 'adv'].includes(tag)) pos = normalizePOS(tag);
      }
      if (!meaning && Array.isArray(hit.defs) && hit.defs.length) {
        const parts = hit.defs[0].split('\t');
        if (!pos && parts[0]) pos = normalizePOS(parts[0]);
        meaning = capitalizeFirst((parts[1] || parts[0]).trim());
      }
    }
    const dmSyns = dmSynRes.status === 'fulfilled' ? dmSynRes.value : null;
    if (Array.isArray(dmSyns)) {
      for (const item of dmSyns) {
        if (synSet.size < 5 && item.word && item.word.toLowerCase() !== wl) {
          synSet.add(capitalizeFirst(item.word));
        }
      }
    }
    const dmMl = dmMlRes.status === 'fulfilled' ? dmMlRes.value : null;
    if (Array.isArray(dmMl)) {
      for (const item of dmMl) {
        if (item.word && item.word.toLowerCase() !== wl && !item.word.includes(' ')) {
          relatedWords.push(item.word);
          if (synSet.size < 5) synSet.add(capitalizeFirst(item.word));
        }
      }
    }
    const dmAnts = dmAntRes.status === 'fulfilled' ? dmAntRes.value : null;
    if (Array.isArray(dmAnts)) {
      for (const item of dmAnts) {
        if (antSet.size < 4 && item.word && item.word.toLowerCase() !== wl) {
          antSet.add(capitalizeFirst(item.word));
        }
      }
    }

    // 4. Fill public-domain classic literary examples from Wikisource when < 2 examples
    if (examples.length < 2) {
      const wsData = wsRes.status === 'fulfilled' ? wsRes.value : null;
      for (const ex of extractWikisourceExamples(wsData, cleanWord)) {
        if (examples.length >= 2) break;
        if (!seenEx.has(ex.text)) {
          seenEx.add(ex.text);
          examples.push(ex);
        }
      }
    }

    if (!meaning) {
      throw new Error(`Could not find "${cleanWord}" online. Check spelling or Wi-Fi connection.`);
    }

    pos = pos || 'Adjective';
    const synonymsList = Array.from(synSet).slice(0, 5);
    const antonymsList = Array.from(antSet).slice(0, 4);

    // 5. Local nearest-neighbor + seed-keyword mood & literary classifier
    let tags = classifyWithLocalBrain(cleanWord, pos, meaning, synonymsList, antonymsList, relatedWords, freqPerMillion, wiktRegister);
    let classifierLabel = 'Auto-tagged via Wiktionary + Wikisource + Datamuse + Lexicon Mood Engine';

    // 5. Optional Gemini refinement if user saved a key
    if (state.settings.geminiApiKey) {
      const ai = await refineWithGemini(cleanWord, pos, meaning, synonymsList, state.settings.geminiApiKey);
      if (ai) {
        if (ai.Meaning) meaning = ai.Meaning;
        if (THEMES_LIST.includes(ai.Theme)) tags.Theme = ai.Theme;
        if (['Person', 'Idea', 'Object', 'Feeling'].includes(ai.Application)) tags.Application = ai.Application;
        if (['Positive', 'Negative', 'Neutral'].includes(ai.Tone)) tags.Tone = ai.Tone;
        if (['Basic', 'Common', 'Advanced'].includes(ai['Difficulty Level'])) tags['Difficulty Level'] = ai['Difficulty Level'];
        if (['Literary', 'Formal', 'Neutral', 'Informal', 'Archaic', 'Technical'].includes(ai.Register)) tags.Register = ai.Register;
        if (ai['Emotion Family'] === '' || EMOTION_FAMILIES_ORDER.includes(ai['Emotion Family'])) {
          tags['Emotion Family'] = ai['Emotion Family'];
          tags['Intensity (1-5)'] = ai['Emotion Family'] ? (Number(ai['Intensity (1-5)']) || 3) : null;
          tags.Energy = ai['Emotion Family'] ? (ai.Energy || 'Low') : '';
          tags.Duration = ai['Emotion Family'] ? (ai.Duration || 'State / mood') : '';
          tags['Shade of Meaning'] = ai['Emotion Family'] ? (ai['Shade of Meaning'] || '') : '';
        }
        classifierLabel = 'Auto-tagged via Wiktionary + Datamuse + Gemini AI';
      }
    }

    const baseSlug = wl.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    let uid = `custom-${baseSlug}`;
    let suffix = 2;
    while (state.byId.has(uid)) {
      uid = `custom-${baseSlug}-${suffix++}`;
    }

    return {
      entry: {
        id: uid,
        Word: capitalizeFirst(cleanWord),
        Meaning: meaning,
        'Part of Speech': pos,
        Application: tags.Application,
        Tone: tags.Tone,
        'Difficulty Level': tags['Difficulty Level'],
        Synonyms: synonymsList.join(', '),
        Antonyms: antonymsList.join(', '),
        Source: 'Added in App (Wi-Fi)',
        Theme: tags.Theme,
        'Emotion Family': tags['Emotion Family'],
        'Intensity (1-5)': tags['Intensity (1-5)'],
        Energy: tags.Energy,
        Duration: tags.Duration,
        Register: tags.Register,
        'Shade of Meaning': tags['Shade of Meaning'],
        'Example (Dickens)': '',
        synonymsList,
        antonymsList,
        ipa,
        audio: null,
        examples: examples.slice(0, 3),
        isCustom: true,
      },
      classifierLabel,
    };
  }

  async function handleAutoFillNewWord() {
    const input = $('#new-word-input');
    const raw = (input.value || '').trim();
    const statusEl = $('#add-word-status');
    const previewEl = $('#add-word-preview');
    const btn = $('#new-word-fetch-btn');

    if (!raw) {
      showToast('Enter a word first.');
      input.focus();
      return;
    }

    const existing = state.byWordLower.get(raw.toLowerCase());
    if (existing && existing.length) {
      statusEl.hidden = false;
      statusEl.className = 'add-word-status';
      statusEl.innerHTML = `"<strong>${esc(existing[0].Word)}</strong>" is already in your Lexicon (${esc(existing[0]['Part of Speech'])}: ${esc(existing[0].Meaning)}). You can still fetch &amp; add an alternate sense below if you like.`;
    } else {
      statusEl.hidden = false;
      statusEl.className = 'add-word-status';
      statusEl.textContent = `Looking up "${raw}" over Wi-Fi (Wiktionary, Free Dictionary & Datamuse)…`;
    }

    previewEl.hidden = true;
    btn.disabled = true;
    btn.textContent = 'Fetching…';

    try {
      const { entry, classifierLabel } = await fetchWordEntourage(raw);
      state.pendingNewWord = entry;
      statusEl.className = 'add-word-status';
      statusEl.textContent = classifierLabel;
      renderNewWordPreview(entry);
    } catch (err) {
      state.pendingNewWord = null;
      statusEl.className = 'add-word-status is-error';
      statusEl.textContent = err.message || 'Lookup failed. Make sure Wi-Fi is connected.';
    } finally {
      btn.disabled = false;
      btn.textContent = 'Auto-Fill via Wi-Fi';
    }
  }

  function renderNewWordPreview(e) {
    const previewEl = $('#add-word-preview');
    previewEl.hidden = false;
    previewEl.innerHTML = `
      <div style="display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:0.5rem;">
        <div>
          <strong style="font-family:var(--font-serif);font-size:1.45rem;">${esc(e.Word)}</strong>
          ${e.ipa ? `<span class="wc-ipa" style="margin-left:0.45rem;">${esc(e.ipa)}</span>` : ''}
        </div>
        <div class="badge-row">
          <span class="badge badge-pos">${esc(e['Part of Speech'])}</span>
          <span class="badge ${difficultyBadgeClass(e['Difficulty Level'])}">${esc(e['Difficulty Level'])}</span>
          <span class="badge ${toneBadgeClass(e.Tone)}">${esc(e.Tone)}</span>
          <span class="badge badge-register">${esc(e.Register)}</span>
        </div>
      </div>

      <p style="font-family:var(--font-serif);font-size:1.05rem;margin:0.65rem 0;">${esc(e.Meaning)}</p>

      <div style="font-size:0.84rem;color:var(--ink-secondary);display:flex;flex-wrap:wrap;gap:0.75rem;margin-bottom:0.65rem;">
        <span><strong>Theme:</strong> ${esc(e.Theme)}</span>
        <span><strong>Emotion Ladder:</strong> ${e['Emotion Family'] ? `${esc(e['Emotion Family'])} (${e['Intensity (1-5)']}/5 · ${esc(e.Energy)} · ${esc(e.Duration)})` : 'None (non-emotional)'}</span>
        ${e['Shade of Meaning'] ? `<span class="badge badge-shade">${esc(e['Shade of Meaning'])}</span>` : ''}
      </div>

      ${e.synonymsList.length ? `<div style="font-size:0.82rem;color:var(--ink-secondary);"><strong>Synonyms:</strong> ${esc(e.synonymsList.join(', '))}</div>` : ''}
      ${e.antonymsList.length ? `<div style="font-size:0.82rem;color:var(--ink-secondary);"><strong>Antonyms:</strong> ${esc(e.antonymsList.join(', '))}</div>` : ''}
      ${e.examples.length ? `<div style="font-size:0.82rem;color:var(--ink-secondary);margin-top:0.4rem;"><strong>Examples fetched:</strong> ${e.examples.length} (&ldquo;${esc(e.examples[0].text.slice(0, 120))}${e.examples[0].text.length > 120 ? '…' : ''}&rdquo;)</div>` : ''}

      <details class="family-mastery-details" style="margin-top:0.8rem;">
        <summary>Optional: Tweak Auto-Filled Tags Before Adding</summary>
        <div class="add-word-edit-grid">
          <div class="filter-field"><label for="nw-meaning">Meaning</label><input type="text" id="nw-meaning" value="${esc(e.Meaning)}"></div>
          <div class="filter-field"><label for="nw-pos">Part of Speech</label>
            <select id="nw-pos">${['Adjective', 'Verb', 'Noun', 'Adverb'].map((p) => `<option value="${p}" ${e['Part of Speech'] === p ? 'selected' : ''}>${p}</option>`).join('')}</select>
          </div>
          <div class="filter-field"><label for="nw-diff">Difficulty</label>
            <select id="nw-diff">${['Basic', 'Common', 'Advanced'].map((d) => `<option value="${d}" ${e['Difficulty Level'] === d ? 'selected' : ''}>${d}</option>`).join('')}</select>
          </div>
          <div class="filter-field"><label for="nw-tone">Tone</label>
            <select id="nw-tone">${['Positive', 'Negative', 'Neutral'].map((t) => `<option value="${t}" ${e.Tone === t ? 'selected' : ''}>${t}</option>`).join('')}</select>
          </div>
          <div class="filter-field"><label for="nw-reg">Register</label>
            <select id="nw-reg">${['Literary', 'Formal', 'Neutral', 'Informal', 'Archaic', 'Technical'].map((r) => `<option value="${r}" ${e.Register === r ? 'selected' : ''}>${r}</option>`).join('')}</select>
          </div>
          <div class="filter-field"><label for="nw-theme">Theme</label>
            <select id="nw-theme">${THEMES_LIST.map((t) => `<option value="${esc(t)}" ${e.Theme === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
          </div>
          <div class="filter-field"><label for="nw-fam">Emotion Family</label>
            <select id="nw-fam"><option value="">None (No Emotion Ladder)</option>${EMOTION_FAMILIES_ORDER.map((f) => `<option value="${esc(f)}" ${e['Emotion Family'] === f ? 'selected' : ''}>${esc(f)}</option>`).join('')}</select>
          </div>
          <div class="filter-field"><label for="nw-int">Intensity (1–5)</label>
            <select id="nw-int">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${(e['Intensity (1-5)'] || 3) === n ? 'selected' : ''}>${n} — ${INTENSITY_LABELS[n]}</option>`).join('')}</select>
          </div>
          <div class="filter-field"><label for="nw-energy">Energy</label>
            <select id="nw-energy">${['Low', 'High'].map((en) => `<option value="${en}" ${(e.Energy || 'Low') === en ? 'selected' : ''}>${en}</option>`).join('')}</select>
          </div>
          <div class="filter-field"><label for="nw-dur">Duration</label>
            <select id="nw-dur">${['Moment', 'State / mood', 'Trait'].map((du) => `<option value="${du}" ${(e.Duration || 'State / mood') === du ? 'selected' : ''}>${du}</option>`).join('')}</select>
          </div>
          <div class="filter-field"><label for="nw-shade">Shade of Meaning</label><input type="text" id="nw-shade" value="${esc(e['Shade of Meaning'])}"></div>
        </div>
      </details>

      <div style="display:flex;gap:0.65rem;flex-wrap:wrap;margin-top:1rem;">
        <button type="button" class="primary-btn" id="confirm-add-word-btn">Add "${esc(e.Word)}" to Lexicon</button>
        <button type="button" class="ghost-btn" id="cancel-add-word-btn">Cancel</button>
      </div>
    `;
  }

  function savePendingNewWord() {
    const e = state.pendingNewWord;
    if (!e) return;

    // Read any optional tweaks from the edit drawer
    const meaningEl = $('#nw-meaning');
    if (meaningEl) {
      e.Meaning = meaningEl.value.trim() || e.Meaning;
      e['Part of Speech'] = $('#nw-pos').value;
      e['Difficulty Level'] = $('#nw-diff').value;
      e.Tone = $('#nw-tone').value;
      e.Register = $('#nw-reg').value;
      e.Theme = $('#nw-theme').value;
      const fam = $('#nw-fam').value;
      e['Emotion Family'] = fam;
      if (fam) {
        e['Intensity (1-5)'] = Number($('#nw-int').value) || 3;
        e.Energy = $('#nw-energy').value || 'Low';
        e.Duration = $('#nw-dur').value || 'State / mood';
        e['Shade of Meaning'] = $('#nw-shade').value.trim();
      } else {
        e['Intensity (1-5)'] = null;
        e.Energy = '';
        e.Duration = '';
        e['Shade of Meaning'] = '';
      }
    }

    state.customWords.push(e);
    saveCustomWords();
    rebuildWordIndex();
    applyDictionaryFilters();
    renderQuizMasteryBars();
    renderSettingsView();

    state.pendingNewWord = null;
    $('#new-word-input').value = '';
    $('#add-word-preview').hidden = true;
    $('#add-word-status').hidden = true;
    showToast(`Added "${e.Word}" to Lexicon${e['Emotion Family'] ? ` & ${e['Emotion Family']} ladder` : ''}!`);
  }

  function renderCustomWordsList() {
    const sec = $('#custom-words-section');
    const listEl = $('#custom-words-list');
    if (!sec || !listEl) return;
    if (!state.customWords.length) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    $('#custom-words-title').textContent = `Added Custom Words (${state.customWords.length})`;
    listEl.innerHTML = state.customWords
      .slice()
      .reverse()
      .map((w) => `
        <div class="custom-word-row">
          <div>
            <button type="button" class="text-link-btn" style="padding:0;font-family:var(--font-serif);font-size:1.05rem;" data-open-modal="${esc(w.id)}">${esc(w.Word)}</button>
            <span class="wli-pos">${esc(w['Part of Speech'])}</span>
            ${w['Emotion Family'] ? `<span class="micro-tag shade" style="margin-left:0.35rem;">${esc(w['Emotion Family'])} · ${w['Intensity (1-5)']}/5</span>` : ''}
            <div style="font-size:0.8rem;color:var(--ink-secondary);">${esc(w.Meaning)}</div>
          </div>
          <button type="button" class="danger-outline-btn" style="padding:0.28rem 0.65rem;font-size:0.78rem;" data-delete-custom="${esc(w.id)}">Remove</button>
        </div>
      `)
      .join('');
  }

  function deleteCustomWord(id) {
    state.customWords = state.customWords.filter((w) => w.id !== id);
    saveCustomWords();
    rebuildWordIndex();
    applyDictionaryFilters();
    renderQuizMasteryBars();
    renderSettingsView();
    showToast('Removed custom word.');
  }

  function exportBackupJSON() {
    const payload = {
      app: 'Lexicon Literary Dictionary PWA',
      version: 2,
      exportedAt: new Date().toISOString(),
      settings: { ...state.settings, geminiApiKey: '' },
      progress: state.progress,
      customWords: state.customWords,
    };
    const filename = `lexicon-backup-${new Date().toISOString().slice(0, 10)}.json`;
    const jsonStr = JSON.stringify(payload, null, 2);
    // Native Android APK Save File dialog (ACTION_CREATE_DOCUMENT)
    if (window.AndroidBridge && typeof window.AndroidBridge.exportBackup === 'function') {
      window.AndroidBridge.exportBackup(filename, jsonStr);
      showToast('Choose where to save your JSON backup.');
      return;
    }
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Backup exported as JSON.');
  }

  const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

  // Returns a cleaned copy of a backup, or throws without touching any saved data
  function parseBackup(text) {
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed) || !isPlainObject(parsed.progress)) throw new Error('Invalid backup structure');

    const count = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    const progress = {};
    for (const [id, p] of Object.entries(parsed.progress)) {
      if (!isPlainObject(p) || !count(p.attempts)) continue;
      progress[id] = { streak: count(p.streak), correct: count(p.correct), attempts: count(p.attempts), lastSeen: count(p.lastSeen) };
      if (Number.isFinite(p.due)) progress[id].due = p.due;
    }
    if (Object.keys(parsed.progress).length && !Object.keys(progress).length) throw new Error('No readable progress');

    const TEXT_FIELDS = ['Meaning', 'Part of Speech', 'Application', 'Tone', 'Difficulty Level', 'Synonyms', 'Antonyms', 'Source',
      'Theme', 'Emotion Family', 'Energy', 'Duration', 'Register', 'Shade of Meaning', 'Example (Dickens)'];
    const strings = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []);
    const customWords = (Array.isArray(parsed.customWords) ? parsed.customWords : [])
      .filter((w) => isPlainObject(w) && typeof w.id === 'string' && w.id && typeof w.Word === 'string' && w.Word.trim())
      .map((w) => {
        const clean = { ...w };
        for (const f of TEXT_FIELDS) clean[f] = typeof w[f] === 'string' ? w[f] : '';
        clean['Intensity (1-5)'] = [1, 2, 3, 4, 5].includes(w['Intensity (1-5)']) ? w['Intensity (1-5)'] : null;
        clean.synonymsList = strings(w.synonymsList);
        clean.antonymsList = strings(w.antonymsList);
        clean.examples = (Array.isArray(w.examples) ? w.examples : []).filter((ex) => isPlainObject(ex) && typeof ex.text === 'string');
        return clean;
      });

    const settings = {};
    if (isPlainObject(parsed.settings)) {
      const s = parsed.settings;
      if (['ivory', 'sepia', 'ink'].includes(s.theme)) settings.theme = s.theme;
      if ([2, 3].includes(s.masteryThreshold)) settings.masteryThreshold = s.masteryThreshold;
      if (Number.isFinite(s.ttsRate) && s.ttsRate >= 0.5 && s.ttsRate <= 2) settings.ttsRate = s.ttsRate;
      if (typeof s.ttsVoiceURI === 'string') settings.ttsVoiceURI = s.ttsVoiceURI;
      if (typeof s.geminiApiKey === 'string' && s.geminiApiKey) settings.geminiApiKey = s.geminiApiKey;
    }
    return { progress, customWords, settings };
  }

  function importBackupJSON(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const backup = parseBackup(String(reader.result));
        const current = Object.keys(state.progress).length;
        const incoming = Object.keys(backup.progress).length;
        if (current && !confirm(`Replace your progress on ${current} studied words with this backup (${incoming} studied words)?`)) {
          showToast('Import cancelled. Your progress is unchanged.');
          return;
        }
        state.progress = backup.progress;
        const existingIds = new Set([...state.baseWords, ...state.customWords].map((w) => w.id));
        for (const cw of backup.customWords) {
          if (!existingIds.has(cw.id)) {
            state.customWords.push(cw);
            existingIds.add(cw.id);
          }
        }
        saveCustomWords();
        rebuildWordIndex();
        state.settings = { ...state.settings, ...backup.settings };
        saveSettings();
        saveProgress();
        renderSettingsView();
        renderQuizMasteryBars();
        applyDictionaryFilters();
        showToast(`Restored ${Object.keys(state.progress).length} studied words & ${state.customWords.length} custom words.`);
      } catch (_) {
        showToast('Not a valid Lexicon backup. Your progress is unchanged.');
      }
    };
    reader.readAsText(file);
  }

  // ------------------------------------------------------------------------
  // Modal Word Card (for Emotion Ladders, Reverse Lookup, Quiz Review)
  // ------------------------------------------------------------------------

  function openWordModal(id, pushHistory = true) {
    const entry = state.byId.get(id);
    if (!entry) return;
    if (pushHistory && state.modalWordId && state.modalWordId !== id) {
      state.modalHistory.push(state.modalWordId);
    }
    state.modalWordId = id;
    $('#modal-word-card').innerHTML = renderWordCardHTML(entry, 'modal');
    if ($('#word-modal').hidden) {
      history.pushState({ view: state.activeView, modal: true }, '', `#${state.activeView}`);
      state.modalOpener = document.activeElement;
    }
    $('#modal-back-btn').hidden = state.modalHistory.length === 0;
    $('#word-modal').hidden = false;
    $('#modal-close-btn').focus({ preventScroll: true });
    document.body.style.overflow = 'hidden';
  }

  // Pass 'keep-history' when the caller is about to navigate, or is already handling Back
  function closeWordModal(mode) {
    if ($('#word-modal').hidden) return;
    $('#word-modal').hidden = true;
    document.body.style.overflow = '';
    state.modalWordId = null;
    state.modalHistory = [];
    if (state.modalOpener && state.modalOpener.isConnected) state.modalOpener.focus({ preventScroll: true });
    state.modalOpener = null;
    if (mode !== 'keep-history' && history.state && history.state.modal) history.back();
  }

  // ------------------------------------------------------------------------
  // View Switching
  // ------------------------------------------------------------------------

  function viewFromHash() {
    const name = location.hash.slice(1);
    return VIEWS.includes(name) ? name : 'dictionary';
  }

  // Navigate to a section and record it, so the browser's Back button returns to the previous one
  function switchView(viewName) {
    const leavingModal = Boolean(history.state && history.state.modal);
    if (leavingModal && viewName === state.activeView) history.back();
    else if (leavingModal) history.replaceState({ view: viewName }, '', `#${viewName}`);
    else if (viewName !== state.activeView) history.pushState({ view: viewName }, '', `#${viewName}`);
    showView(viewName);
  }

  function handlePopState(e) {
    const target = e.state || {};
    if (!target.modal) closeWordModal('keep-history');
    if (!target.detail && $('#dict-layout').classList.contains('mobile-detail-open')) closeMobileDetail(true);
    const view = VIEWS.includes(target.view) ? target.view : viewFromHash();
    if (view !== state.activeView) showView(view);
  }

  function showView(viewName) {
    if (viewName !== 'dictionary') setLookupMode(false);
    state.activeView = viewName;
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${viewName}`));
    $$('.nav-btn, .mobile-nav-btn').forEach((b) => {
      const active = b.dataset.view === viewName;
      b.classList.toggle('active', active);
      if (active) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });

    if (viewName === 'ladders') renderEmotionLadders();
    if (viewName === 'reverse') runReverseLookup();
    if (viewName === 'quiz') {
      renderQuizMasteryBars();
      updateQuizLobbyInfo();
    }
    if (viewName === 'settings') renderSettingsView();

    window.scrollTo({ top: 0 });
  }

  // ------------------------------------------------------------------------
  // Event Wiring
  // ------------------------------------------------------------------------

  function bindEvents() {
    // Primary + Mobile navigation
    $$('.nav-btn, .mobile-nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    $('#brand-home').addEventListener('click', (e) => {
      e.preventDefault();
      switchView('dictionary');
    });

    // Dictionary search & filters
    const searchInput = $('#dict-search');
    const clearBtn = $('#dict-search-clear');
    const onSearch = debounce(() => {
      state.dictQuery = searchInput.value;
      clearBtn.hidden = !state.dictQuery;
      applyDictionaryFilters();
    }, 90);
    searchInput.addEventListener('input', onSearch);
    clearBtn.addEventListener('click', () => {
      searchInput.value = '';
      state.dictQuery = '';
      clearBtn.hidden = true;
      applyDictionaryFilters();
      searchInput.focus();
    });

    $('#dict-quick-filters').addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-btn');
      if (!btn) return;
      $$('#dict-quick-filters .pill-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.dictQuickFilter = btn.dataset.qfilter;
      applyDictionaryFilters();
    });

    $('#alpha-strip').addEventListener('click', (e) => {
      const btn = e.target.closest('.alpha-btn');
      if (!btn) return;
      $$('#alpha-strip .alpha-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.dictLetter = btn.dataset.letter;
      applyDictionaryFilters();
    });

    $('#dict-random-btn').addEventListener('click', () => {
      const pool = state.dictFiltered.length ? state.dictFiltered : state.words;
      const pick = pool[Math.floor(Math.random() * pool.length)];
      if (pick) selectDictionaryWord(pick.id, true, true);
    });

    $('#dict-word-list').addEventListener('click', (e) => {
      const loadMore = e.target.closest('#dict-load-more');
      if (loadMore) {
        state.dictRenderLimit += 100;
        renderDictionaryList();
        return;
      }
      const item = e.target.closest('.word-list-item');
      if (item) {
        // On phones, Back from a word opened in the list should return to the list
        selectDictionaryWord(item.dataset.selectWord, window.innerWidth > 920, true);
      }
    });

    $('#word-card-container').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-lookup-id]');
      if (chip) selectDictionaryWord(chip.dataset.lookupId, !state.cardIsEmpty, true);
      else if (e.target.closest('#lookup-online-btn')) lookUpOnline();
      else if (e.target.closest('#lookup-add-btn')) addLookupEntry();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshSharedData();
    });
    window.addEventListener('storage', refreshSharedData);

    $('#detail-back-btn').addEventListener('click', () => {
      if (state.dictHistory.length > 0) {
        const prevId = state.dictHistory.pop();
        selectDictionaryWord(prevId, false, true);
      } else {
        closeMobileDetail();
      }
    });

    // Emotion Ladders controls (tap-to-open list + intensity pills)
    $('#ladder-family-trigger').addEventListener('click', (e) => {
      e.stopPropagation();
      const dd = $('#ladder-family-dropdown');
      const trig = $('#ladder-family-trigger');
      const willOpen = dd.hidden;
      dd.hidden = !willOpen;
      trig.setAttribute('aria-expanded', String(willOpen));
    });

    $('#ladder-family-list').addEventListener('click', (e) => {
      const btn = e.target.closest('.family-btn');
      if (!btn) return;
      state.ladderFamily = btn.dataset.family;
      closeFamilyDropdown();
      renderEmotionLadders();
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('#family-picker-wrap')) {
        closeFamilyDropdown();
      }
    });

    $('#ladder-intensity-pills').addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-btn');
      if (!btn) return;
      state.ladderIntensity = Number(btn.dataset.val);
      renderEmotionLadders();
    });

    function wireSubfilterPills(containerId, prop) {
      $(containerId).addEventListener('click', (e) => {
        const btn = e.target.closest('.pill-btn');
        if (!btn) return;
        $$(`${containerId} .pill-btn`).forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state[prop] = btn.dataset.val;
        renderEmotionLadders();
      });
    }
    wireSubfilterPills('#ladder-energy-pills', 'ladderEnergy');
    wireSubfilterPills('#ladder-duration-pills', 'ladderDuration');
    wireSubfilterPills('#ladder-register-pills', 'ladderRegister');

    $('#ladder-quiz-family-btn').addEventListener('click', () => {
      state.quizMode = 'ladder';
      $$('#quiz-mode-grid .mode-card').forEach((c) => {
        const isLadder = c.dataset.mode === 'ladder';
        c.classList.toggle('active', isLadder);
        c.setAttribute('aria-checked', String(isLadder));
      });
      $('#quiz-family').value = state.ladderFamily;
      $('#quiz-difficulty').value = '';
      exitQuizToLobby();
      switchView('quiz');
    });

    // Reverse Lookup controls
    ['#rev-theme', '#rev-application', '#rev-tone', '#rev-register', '#rev-difficulty', '#rev-intensity', '#rev-dickens-only', '#rev-sort'].forEach((sel) => {
      $(sel).addEventListener('change', runReverseLookup);
    });

    $('#rev-reset-btn').addEventListener('click', () => {
      $('#rev-theme').value = '';
      $('#rev-application').value = '';
      $('#rev-tone').value = '';
      $('#rev-register').value = '';
      $('#rev-difficulty').value = '';
      $('#rev-intensity').value = '';
      $('#rev-dickens-only').checked = false;
      $('#rev-sort').value = 'alpha-asc';
      runReverseLookup();
    });

    $('#rev-results-grid').addEventListener('click', (e) => {
      if (e.target.closest('#rev-load-more')) {
        state.revLimit += 80;
        renderReverseResults();
      }
    });

    // Quiz Lobby controls
    $('#quiz-mode-grid').addEventListener('click', (e) => {
      const card = e.target.closest('.mode-card');
      if (!card) return;
      state.quizMode = card.dataset.mode;
      $$('#quiz-mode-grid .mode-card').forEach((c) => {
        const active = c === card;
        c.classList.toggle('active', active);
        c.setAttribute('aria-checked', String(active));
      });
      updateQuizLobbyInfo();
    });

    ['#quiz-difficulty', '#quiz-family', '#quiz-queue', '#quiz-tr-subtype'].forEach((sel) => {
      $(sel).addEventListener('change', updateQuizLobbyInfo);
    });

    $('#quiz-start-btn').addEventListener('click', startQuizSession);
    $('#quiz-exit-btn').addEventListener('click', exitQuizToLobby);

    // Quiz Stage delegation
    $('#quiz-stage-card').addEventListener('click', (e) => {
      const optBtn = e.target.closest('[data-quiz-opt]');
      if (optBtn) {
        handleOptionAnswer(Number(optBtn.dataset.quizOpt));
        return;
      }
      const pickBtn = e.target.closest('[data-pick-order]');
      if (pickBtn && state.quizSession && !state.quizSession.answered) {
        const w = state.byId.get(pickBtn.dataset.pickOrder);
        if (w) {
          state.quizSession.orderSelection.push(w);
          renderLadderOrderStage(state.quizSession.questions[state.quizSession.index]);
        }
        return;
      }
      const unpick = e.target.closest('[data-unpick-slot]');
      if (unpick && state.quizSession && !state.quizSession.answered) {
        const idx = Number(unpick.dataset.unpickSlot);
        if (idx < state.quizSession.orderSelection.length) {
          state.quizSession.orderSelection.splice(idx, 1);
          renderLadderOrderStage(state.quizSession.questions[state.quizSession.index]);
        }
        return;
      }
      if (e.target.closest('#order-clear-btn') && state.quizSession && !state.quizSession.answered) {
        state.quizSession.orderSelection = [];
        renderLadderOrderStage(state.quizSession.questions[state.quizSession.index]);
        return;
      }
      if (e.target.closest('#order-submit-btn')) {
        handleOrderSubmit();
      }
    });

    $('#quiz-feedback-card').addEventListener('click', (e) => {
      if (e.target.closest('#quiz-next-btn')) {
        advanceQuiz();
      }
    });

    $('#quiz-summary').addEventListener('click', (e) => {
      if (e.target.closest('#quiz-again-btn')) startQuizSession();
      if (e.target.closest('#quiz-back-lobby-btn')) exitQuizToLobby();
    });

    // Keyboard shortcuts during Quiz
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#word-modal').hidden) {
        closeWordModal();
        return;
      }
      if (state.activeView !== 'quiz' || !state.quizSession || $('#quiz-runner').hidden) return;
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;

      const q = state.quizSession.questions[state.quizSession.index];
      if (!state.quizSession.answered && ['1', '2', '3', '4'].includes(e.key) && q.options) {
        const idx = Number(e.key) - 1;
        if (idx < q.options.length) handleOptionAnswer(idx);
      } else if (state.quizSession.answered && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        advanceQuiz();
      } else if (e.key.toLowerCase() === 'a' && q.word) {
        playPronunciation(q.word, null);
      }
    });

    // Global delegation: Listen audio, Clickable Synonyms/Antonyms, Open Ladder, Open Modal
    document.addEventListener('click', (e) => {
      const audioBtn = e.target.closest('[data-play-word]');
      if (audioBtn) {
        e.stopPropagation();
        const entry = state.byId.get(audioBtn.dataset.playWord);
        playPronunciation(entry, audioBtn);
        return;
      }

      const jumpBtn = e.target.closest('[data-jump-id]');
      if (jumpBtn) {
        e.stopPropagation();
        const targetId = jumpBtn.dataset.jumpId;
        const ctx = jumpBtn.dataset.jumpCtx;
        if (ctx === 'modal') {
          openWordModal(targetId, true);
        } else {
          selectDictionaryWord(targetId, true, true);
        }
        return;
      }

      const ladderBtn = e.target.closest('[data-open-ladder]');
      if (ladderBtn) {
        e.stopPropagation();
        closeWordModal('keep-history');
        state.ladderFamily = ladderBtn.dataset.openLadder;
        state.ladderIntensity = 0;
        state.ladderEnergy = '';
        state.ladderDuration = '';
        state.ladderRegister = '';
        $$('#ladder-energy-pills .pill-btn, #ladder-duration-pills .pill-btn, #ladder-register-pills .pill-btn').forEach((b) => {
          b.classList.toggle('active', b.dataset.val === '');
        });
        switchView('ladders');
        return;
      }

      const modalTrigger = e.target.closest('[data-open-modal]');
      if (modalTrigger) {
        openWordModal(modalTrigger.dataset.openModal, false);
      }
    });

    // Modal controls
    $('#modal-close-btn').addEventListener('click', closeWordModal);
    $('#word-modal').addEventListener('click', (e) => {
      if (e.target === $('#word-modal')) closeWordModal();
    });
    $('#modal-back-btn').addEventListener('click', () => {
      if (state.modalHistory.length) {
        const prev = state.modalHistory.pop();
        openWordModal(prev, false);
      }
    });
    $('#modal-open-dict-btn').addEventListener('click', () => {
      const id = state.modalWordId;
      closeWordModal('keep-history');
      if (id) {
        switchView('dictionary');
        selectDictionaryWord(id, true, true);
      }
    });

    // Settings controls
    $('#theme-selector').addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-btn');
      if (!btn) return;
      state.settings.theme = btn.dataset.theme;
      saveSettings();
      applyTheme(state.settings.theme);
    });

    $('#setting-streak-threshold').addEventListener('change', (e) => {
      state.settings.masteryThreshold = Number(e.target.value) || 3;
      saveSettings();
      renderSettingsView();
      renderQuizMasteryBars();
      showToast(`Mastery threshold set to ${state.settings.masteryThreshold} correct reviews in a row.`);
    });

    $('#setting-tts-rate').addEventListener('input', (e) => {
      state.settings.ttsRate = Number(e.target.value);
      $('#setting-rate-label').textContent = `${state.settings.ttsRate}x`;
      saveSettings();
    });

    $('#setting-tts-voice').addEventListener('change', (e) => {
      state.settings.ttsVoiceURI = e.target.value;
      saveSettings();
    });

    // Settings: One-Word Auto-Fill & Custom Words
    $('#new-word-fetch-btn').addEventListener('click', handleAutoFillNewWord);
    $('#new-word-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleAutoFillNewWord();
      }
    });
    $('#save-gemini-key-btn').addEventListener('click', () => {
      state.settings.geminiApiKey = ($('#setting-gemini-key').value || '').trim();
      saveSettings();
      showToast(state.settings.geminiApiKey ? 'Gemini API key saved on this device.' : 'Gemini API key cleared.');
    });
    $('#add-word-preview').addEventListener('click', (e) => {
      if (e.target.closest('#confirm-add-word-btn')) {
        savePendingNewWord();
      } else if (e.target.closest('#cancel-add-word-btn')) {
        state.pendingNewWord = null;
        $('#add-word-preview').hidden = true;
        $('#add-word-status').hidden = true;
      }
    });
    $('#custom-words-list').addEventListener('click', (e) => {
      const delBtn = e.target.closest('[data-delete-custom]');
      if (delBtn) {
        deleteCustomWord(delBtn.dataset.deleteCustom);
      }
    });

    $('#export-backup-btn').addEventListener('click', exportBackupJSON);
    $('#import-backup-input').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      importBackupJSON(file);
      e.target.value = '';
    });

    $('#reset-progress-btn').addEventListener('click', () => {
      if (confirm('Reset all quiz mastery progress? Consider exporting a JSON backup first.')) {
        state.progress = {};
        saveProgress();
        renderSettingsView();
        renderQuizMasteryBars();
        applyDictionaryFilters();
        showToast('All quiz progress has been reset.');
      }
    });

    // Online / Offline indicator
    function updateOnlineStatus() {
      const pill = $('#offline-indicator');
      const txt = $('#offline-indicator-text');
      if (navigator.onLine) {
        pill.classList.remove('is-offline');
        txt.textContent = 'Offline-Ready';
      } else {
        pill.classList.add('is-offline');
        txt.textContent = 'Offline Mode';
      }
    }
    window.addEventListener('online', updateOnlineStatus);
    window.addEventListener('offline', updateOnlineStatus);
    updateOnlineStatus();
  }

  // ------------------------------------------------------------------------
  // Bootstrap & Service Worker Registration
  // ------------------------------------------------------------------------

  async function init() {
    loadStorage();
    applyTheme(state.settings.theme);
    buildAlphaStrip();
    bindEvents();

    if ('speechSynthesis' in window) {
      populateVoices();
      window.speechSynthesis.onvoiceschanged = populateVoices;
    }

    // Register Service Worker for full offline PWA support
    if ('serviceWorker' in navigator) {
      const wasControlled = Boolean(navigator.serviceWorker.controller);
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (wasControlled) showToast('Lexicon has been updated. Reload to see the latest version.', 8000);
      });
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // Native PWA Install prompt button (Chrome / Android / Edge)
    let deferredInstallPrompt = null;
    const installBtn = $('#pwa-install-btn');
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      if (installBtn) installBtn.hidden = false;
    });
    if (installBtn) {
      installBtn.addEventListener('click', async () => {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          showToast('Lexicon installed for offline use!');
        }
        deferredInstallPrompt = null;
        installBtn.hidden = true;
      });
    }
    window.addEventListener('appinstalled', () => {
      if (installBtn) installBtn.hidden = true;
      showToast('Lexicon installed on your device!');
    });

    try {
      let res = await fetch('./data/words.json');
      if (!res.ok) {
        // Fallback to sample if full build hasn't been generated yet
        res = await fetch('./data/words_sample.json');
      }
      if (!res.ok) throw new Error('Dataset not found');
      const rawWords = await res.json();
      state.baseWords = rawWords;
      rebuildWordIndex();

      $('#loading-screen').hidden = true;
      $('#main-content').hidden = false;

      applyDictionaryFilters();
      renderQuizMasteryBars();
      updateQuizLobbyInfo();

      // Reopen the section in the address bar, e.g. after a reload
      const startView = viewFromHash();
      const lookupText = new URLSearchParams(location.search).get('lookup');
      history.replaceState({ view: lookupText ? 'dictionary' : startView }, '', `${location.pathname}#${lookupText ? 'dictionary' : startView}`);
      window.addEventListener('popstate', handlePopState);
      if (lookupText) {
        setLookupMode(true);
        performLookup(lookupText);
      } else if (startView !== 'dictionary') {
        showView(startView);
      }
    } catch (err) {
      $('#loading-screen').innerHTML = `
        <div class="loading-card">
          <div class="loading-mark">!</div>
          <p class="loading-title">Could not load vocabulary data</p>
          <p class="loading-sub">Run <code>python build_data.py</code> to generate <code>data/words.json</code> and serve over HTTP.</p>
        </div>
      `;
    }
  }

  // Android hardware/gesture Back button hook (returns true if handled in-app)
  window.__lexiconHandleBack = function () {
    if (!$('#word-modal').hidden) {
      closeWordModal();
      return true;
    }
    if (state.activeView === 'quiz' && !$('#quiz-runner').hidden) {
      exitQuizToLobby();
      return true;
    }
    if (state.activeView === 'dictionary') {
      if (state.dictHistory.length > 0) {
        const prevId = state.dictHistory.pop();
        selectDictionaryWord(prevId, false, true);
        return true;
      }
      // Opened from another app: Back returns to that app
      if (state.lookupMode) return false;
      if ($('#dict-layout').classList.contains('mobile-detail-open')) {
        closeMobileDetail();
        return true;
      }
    }
    if (state.activeView !== 'dictionary') {
      switchView('dictionary');
      return true;
    }
    return false;
  };

  window.__lexiconRefresh = refreshSharedData;

  document.addEventListener('DOMContentLoaded', init);
})();
