/**
 * Transcript UI — continuous paragraph flow display with speaker diarization
 * 
 * Design: All text flows as one continuous paragraph.
 * - Translated text: white (primary color)
 * - Original text (pending translation): cyan/accent color  
 * - Provisional text (being recognized): dimmed
 * - Speaker labels: shown when speaker changes (e.g. "Speaker 1:")
 * - Language badges: shown when detected language changes (e.g. "🇯🇵 JA")
 * - Confidence: low-confidence segments highlighted
 */

export class TranscriptUI {
    constructor(container) {
        this.container = container;
        this.contentEl = null;
        this.maxChars = 1200;
        this.fontSize = 16;
        this.viewMode = 'single'; // 'single' or 'dual'

        // Segments: each has { original, translation, status, speaker, language, confidence }
        this.segments = [];
        // sessionLog: parallel array — never trimmed, holds complete session history
        this.sessionLog = [];
        this.provisionalText = '';
        this.provisionalSpeaker = null;
        this.provisionalLanguage = null;
        // Source-side provisional (OpenAI Realtime: source ASR is separate from target).
        // Soniox leaves this empty; its provisionalText carries the source-language ASR.
        this.sourceProvisionalText = '';
        // Provider hint — Soniox puts source-language in provisionalText; OpenAI
        // splits source/target streams; Qwen Live Flash emits target-only.
        // Backing field for the `provider` getter/setter below.
        this._provider = 'soniox';
        this.currentSpeaker = null; // Track current speaker to detect changes
        this.currentLanguage = null; // Track current language to detect changes
        this.lastConfidence = null; // Last confidence score from Soniox

        // Meeting mode: speaker id → display name (persisted), and inline rename.
        this.speakerNames = this._loadSpeakerNames();
        this._editingSpeaker = false;
        this._renderPending = false;
        this.container.addEventListener('click', (e) => {
            const el = e.target.closest('[data-speaker]');
            if (el && this.container.contains(el)) this._startRename(el);
        });
        // Meeting mode defaults to the side-by-side view.
        if (localStorage.getItem('view_mode') === 'dual') {
            this.viewMode = 'dual';
            document.getElementById('overlay-view')?.classList.add('dual-view');
            document.getElementById('btn-view-mode')?.classList.add('active');
        }
    }

    // ─── Caption relay (share live captions via tools/caption-relay) ──

    /**
     * Push the latest rows to the local relay (127.0.0.1:4317), throttled.
     * The relay merges rows by id and streams them to browser viewers.
     * If the relay isn't running, fail quietly and retry later.
     */
    _schedulePublish() {
        if (this._publishTimer) return;
        const now = Date.now();
        if (this._relayDownUntil && now < this._relayDownUntil) return;
        this._publishTimer = setTimeout(() => {
            this._publishTimer = null;
            this._publish();
        }, 400);
    }

    async _publish() {
        const rows = this.sessionLog.slice(-40).map(s => ({
            id: s.createdAt,
            speaker: s.speaker ?? null,
            src: s.original || '',
            tgt: s.translation || '',
            pending: s.status !== 'translated',
        }));
        const body = {
            names: this.speakerNames,
            rows,
            provisional: this.provisionalText
                ? { speaker: this.provisionalSpeaker ?? null, text: this.provisionalText }
                : null,
        };
        try {
            await fetch('http://127.0.0.1:4317/push', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            this._relayDownUntil = 0;
        } catch {
            this._relayDownUntil = Date.now() + 5000;
        }
    }

    // ─── Speaker names ──────────────────────────────────────

    _loadSpeakerNames() {
        try {
            const raw = localStorage.getItem('speaker_names');
            const parsed = raw ? JSON.parse(raw) : {};
            return (parsed && typeof parsed === 'object') ? parsed : {};
        } catch {
            return {};
        }
    }

    _saveSpeakerNames() {
        localStorage.setItem('speaker_names', JSON.stringify(this.speakerNames));
    }

    /** Display name for a Soniox speaker id ("1" → "Sophia" or "Speaker 1"). */
    speakerName(id) {
        if (id === null || id === undefined || id === '') return '';
        const name = this.speakerNames[String(id)];
        return name ? name : `Speaker ${id}`;
    }

    /** Clear all speaker names (new meeting). */
    resetSpeakerNames() {
        this.speakerNames = {};
        this._saveSpeakerNames();
        this._render();
    }

    _speakerColorIndex(id) {
        const n = parseInt(id, 10);
        return Number.isFinite(n) ? ((n - 1) % 6 + 6) % 6 : 0;
    }

    _startRename(el) {
        if (this._editingSpeaker) return;
        const id = el.getAttribute('data-speaker');
        if (!id) return;
        this._editingSpeaker = true;
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'speaker-rename';
        input.value = this.speakerNames[id] || '';
        input.placeholder = `Speaker ${id}`;
        el.replaceWith(input);
        input.focus();
        let done = false;
        const finish = (save) => {
            if (done) return;
            done = true;
            if (save) {
                const v = input.value.trim();
                if (v) this.speakerNames[id] = v;
                else delete this.speakerNames[id];
                this._saveSpeakerNames();
            }
            this._editingSpeaker = false;
            this._renderPending = false;
            this._render();
        };
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
            e.stopPropagation();
        });
        input.addEventListener('blur', () => finish(true));
    }

    get provider() {
        return this._provider;
    }

    set provider(value) {
        this._provider = value;
        // Qwen Live Flash has no source channel — strip the dual-view CSS class
        // so the overlay reverts to single-column layout even if viewMode='dual'.
        const overlay = document.getElementById('overlay-view');
        if (overlay) {
            const wantsDual = this.viewMode === 'dual' && value !== 'qwen';
            overlay.classList.toggle('dual-view', wantsDual);
        }
    }

    /**
     * Update display settings
     */
    configure({ maxLines, showOriginal, fontSize, fontColor, viewMode }) {
        if (maxLines !== undefined) this.maxChars = maxLines * 160;
        if (fontSize !== undefined) {
            this.fontSize = fontSize;
            this.container.style.setProperty('--transcript-font-size', `${fontSize}px`);
        }
        if (fontColor !== undefined) {
            this.fontColor = fontColor;
            this.container.style.setProperty('--transcript-font-color', fontColor);
        }
        if (viewMode !== undefined) {
            this.viewMode = viewMode;
            localStorage.setItem('view_mode', viewMode);
            const overlay = document.getElementById('overlay-view');
            if (overlay) {
                const wantsDual = viewMode === 'dual' && this._provider !== 'qwen';
                overlay.classList.toggle('dual-view', wantsDual);
            }
            this._render();
        }
    }

    /**
     * Add finalized original text (pending translation)
     */
    addOriginal(text, speaker, language) {
        this._removeListening();
        const seg = {
            original: text,
            translation: null,
            status: 'original',
            speaker: speaker || null,
            language: language || null,
            confidence: this.lastConfidence,
            createdAt: Date.now(),
        };
        this.segments.push(seg);
        // Also push a separate copy to sessionLog (never trimmed)
        this.sessionLog.push({
            original: text,
            translation: null,
            status: 'original',
            speaker: speaker || null,
            language: language || null,
            confidence: this.lastConfidence,
            createdAt: seg.createdAt,
        });
        if (speaker) this.currentSpeaker = speaker;
        if (language) this.currentLanguage = language;
        this._cleanupStaleOriginals();
        this._render();
    }

    /**
     * Apply translation to the oldest untranslated segment
     */
    addTranslation(text) {
        const seg = this.segments.find(s => s.status === 'original');
        if (seg) {
            seg.translation = text;
            seg.status = 'translated';
            // Mirror update in sessionLog: find matching entry by createdAt
            const logSeg = this.sessionLog.find(
                s => s.status === 'original' && s.createdAt === seg.createdAt
            );
            if (logSeg) {
                logSeg.translation = text;
                logSeg.status = 'translated';
            }
        } else {
            const newSeg = {
                original: '',
                translation: text,
                status: 'translated',
                speaker: null,
                createdAt: Date.now(),
            };
            this.segments.push(newSeg);
            this.sessionLog.push({ ...newSeg });
        }
        this._render();
    }

    /**
     * Update provisional (in-progress) text
     */
    setProvisional(text, speaker, language) {
        this._removeListening();
        this.provisionalText = text;
        this.provisionalSpeaker = speaker || null;
        this.provisionalLanguage = language || null;
        this._render();
    }

    /**
     * Clear provisional text
     */
    clearProvisional() {
        this.provisionalText = '';
        this.provisionalSpeaker = null;
        this.provisionalLanguage = null;
        this._render();
    }

    /**
     * Set source-side provisional (OpenAI Realtime only). Renders on the source
     * panel in dual view; ignored in single view (which shows target only).
     */
    setSourceProvisional(text) {
        this._removeListening();
        this.sourceProvisionalText = text || '';
        this._render();
    }

    clearSourceProvisional() {
        this.sourceProvisionalText = '';
        this._render();
    }

    /**
     * Check if there is any content to display
     */
    hasContent() {
        return this.segments.length > 0 || this.provisionalText ||
            !!this.container.querySelector('.listening-indicator');
    }

    /**
     * Show placeholder state
     */
    showPlaceholder() {
        this.container.innerHTML = `
      <div class="transcript-placeholder">
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.4">
          <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>
          <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
          <line x1="12" y1="19" x2="12" y2="23"/>
          <line x1="8" y1="23" x2="16" y2="23"/>
        </svg>
        <p>Press ▶ to start translating</p>
        <p class="shortcut-hint">⌘ Enter</p>
      </div>
    `;
        this.segments = [];
        this.sessionLog = [];
        this.provisionalText = '';
        this.provisionalSpeaker = null;
        this.provisionalLanguage = null;
        this.currentSpeaker = null;
        this.currentLanguage = null;
        this.lastConfidence = null;
        this.contentEl = null;
    }

    /**
     * Show listening state
     */
    showListening() {
        // Remove existing indicators first (prevent duplicates)
        this.container.querySelectorAll('.listening-indicator').forEach(el => el.remove());

        const placeholder = this.container.querySelector('.transcript-placeholder');
        if (placeholder) placeholder.remove();

        this._ensureContent();

        const indicator = document.createElement('div');
        indicator.className = 'listening-indicator';
        indicator.innerHTML = `
            <div class="listening-waves">
                <span></span><span></span><span></span><span></span><span></span>
            </div>
            <p>Listening...</p>
        `;
        this.contentEl.appendChild(indicator);
    }

    /**
     * Show status message in transcript area (e.g. loading model)
     */
    showStatusMessage(message) {
        this._ensureContent();
        let statusEl = this.contentEl.querySelector('.pipeline-status');
        if (!statusEl) {
            statusEl = document.createElement('div');
            statusEl.className = 'pipeline-status';
            statusEl.style.cssText = 'text-align:center; padding:8px; color:rgba(255,255,255,0.5); font-size:13px;';
            this.contentEl.appendChild(statusEl);
        }
        statusEl.textContent = message;
    }

    /**
     * Remove status message
     */
    removeStatusMessage() {
        if (this.contentEl) {
            const statusEl = this.contentEl.querySelector('.pipeline-status');
            if (statusEl) statusEl.remove();
        }
    }

    /**
     * Get transcript as plain text for copying
     */
    getPlainText() {
        let lines = [];
        for (const seg of this.segments) {
            if (seg.original) lines.push(seg.original);
            if (seg.translation) lines.push(seg.translation);
            if (seg.original || seg.translation) lines.push('');
        }
        if (this.provisionalText) lines.push(this.provisionalText);
        return lines.join('\n').trim();
    }

    /**
     * Get formatted content for saving to file (markdown with metadata)
     */
    getFormattedContent(metadata = {}) {
        if (this.segments.length === 0) return null;

        const lines = [];

        // Metadata header
        lines.push('---');
        lines.push(`date: ${new Date().toISOString()}`);
        if (metadata.model) lines.push(`model: ${metadata.model}`);
        if (metadata.sourceLang) lines.push(`source_language: ${metadata.sourceLang}`);
        if (metadata.targetLang) lines.push(`target_language: ${metadata.targetLang}`);
        if (metadata.duration) lines.push(`recording_duration: ${metadata.duration}`);
        if (metadata.audioSource) lines.push(`audio_source: ${metadata.audioSource}`);
        lines.push(`segments: ${this.segments.length}`);
        lines.push('---');
        lines.push('');

        // Transcript entries
        for (const seg of this.segments) {
            if (seg.speaker) lines.push(`**${this.speakerName(seg.speaker)}:**`);
            if (seg.original) lines.push(`> ${seg.original}`);
            if (seg.translation) lines.push(seg.translation);
            lines.push('');
        }

        return lines.join('\n').trim();
    }

    /**
     * Check if there are segments to save
     */
    hasSegments() {
        return this.segments.length > 0;
    }

    /**
     * Check if sessionLog has content (full session, not display buffer)
     */
    hasSessionContent() {
        return this.sessionLog.length > 0;
    }

    /**
     * Get full session text from sessionLog (never trimmed).
     * Returns formatted markdown with all segments.
     */
    getFullSessionText(metadata = {}) {
        if (this.sessionLog.length === 0) return null;

        const lines = [];

        // YAML frontmatter
        lines.push('---');
        const now = new Date();
        lines.push(`date: ${now.toISOString().slice(0, 10)}`);
        lines.push(`time: ${now.toTimeString().slice(0, 8)}`);
        if (metadata.duration) lines.push(`duration: ${metadata.duration}`);
        if (metadata.sourceLang) lines.push(`source_lang: ${metadata.sourceLang}`);
        if (metadata.targetLang) lines.push(`target_lang: ${metadata.targetLang}`);
        if (metadata.mode) lines.push(`mode: ${metadata.mode}`);
        if (metadata.audioSource) lines.push(`audio_source: ${metadata.audioSource}`);
        if (metadata.model) lines.push(`model: ${metadata.model}`);
        lines.push(`segments: ${this.sessionLog.length}`);
        lines.push('---');
        lines.push('');

        // Transcript entries
        for (const seg of this.sessionLog) {
            if (seg.speaker) lines.push(`**${this.speakerName(seg.speaker)}:**`);
            if (seg.original) lines.push(`> ${seg.original}`);
            if (seg.translation) lines.push(seg.translation);
            lines.push('');
        }

        return lines.join('\n').trim();
    }

    /**
     * Clear session log (call after saving)
     */
    clearSession() {
        this.sessionLog = [];
    }

    /**
     * Clear display buffer only (segments array).
     * sessionLog is NOT cleared — use clearSession() explicitly.
     */
    clear() {
        this.container.innerHTML = '';
        this.segments = [];
        this.provisionalText = '';
        this.provisionalSpeaker = null;
        this.provisionalLanguage = null;
        this.currentSpeaker = null;
        this.currentLanguage = null;
        this.lastConfidence = null;
        this.contentEl = null;
    }

    /**
     * Update confidence score
     */
    setConfidence(confidence) {
        this.lastConfidence = confidence;
    }

    // ─── Internal ──────────────────────────────────────────

    _ensureContent() {
        if (!this.contentEl) {
            this.container.innerHTML = '';
            this.contentEl = document.createElement('div');
            this.contentEl.className = 'transcript-flow';
            this.container.appendChild(this.contentEl);
        }
    }

    _removeListening() {
        const indicator = this.container.querySelector('.listening-indicator');
        if (indicator) indicator.remove();
    }

    _render() {
        // Don't clobber the inline rename input; render once editing ends.
        if (this._editingSpeaker) {
            this._renderPending = true;
            return;
        }
        this._ensureContent();
        this._trimSegments();

        // Qwen Live Flash is translation-only (no source transcript channel),
        // so force single-panel even when the user picked dual view — otherwise
        // the source panel sits empty / shows dim provisional noise.
        if (this.viewMode === 'dual' && this.provider !== 'qwen') {
            this._renderDual();
        } else {
            this._renderSingle();
        }
        this._schedulePublish();
    }

    _renderSingle() {
        let html = '';
        let lastRenderedSpeaker = null;
        let lastRenderedLang = null;

        for (const seg of this.segments) {
            // Speaker label
            if (seg.speaker && seg.speaker !== lastRenderedSpeaker) {
                html += `<span class="speaker-label spk-${this._speakerColorIndex(seg.speaker)}" data-speaker="${this._esc(String(seg.speaker))}">${this._esc(this.speakerName(seg.speaker))}:</span> `;
                lastRenderedSpeaker = seg.speaker;
            }

            // Language badge
            if (seg.language && seg.language !== lastRenderedLang) {
                html += `<span class="lang-badge">${this._langEmoji(seg.language)}</span> `;
                lastRenderedLang = seg.language;
            }

            if (seg.status === 'translated' && seg.translation) {
                const confidenceClass = (seg.confidence !== null && seg.confidence < 0.7) ? ' low-confidence' : '';
                html += `<div class="seg-block">`;
                html += `<div class="seg-translated${confidenceClass}">${this._esc(seg.translation)}</div>`;
                html += `</div>`;
            }
            // Skip 'original' segments in single mode — wait for translation
        }

        if (this.provisionalText) {
            if (this.provisionalSpeaker && this.provisionalSpeaker !== lastRenderedSpeaker) {
                html += `<span class="speaker-label spk-${this._speakerColorIndex(this.provisionalSpeaker)}">${this._esc(this.speakerName(this.provisionalSpeaker))}:</span> `;
            }
            if (this.provisionalLanguage && this.provisionalLanguage !== lastRenderedLang) {
                html += `<span class="lang-badge">${this._langEmoji(this.provisionalLanguage)}</span> `;
            }
            // OpenAI splits source/target streams: when sourceProvisionalText is
            // present, provisionalText is already the translated stream → render
            // as bright translated text. Qwen Live Flash is translation-only —
            // provisionalText is the target language too. Soniox uses
            // provisionalText for source ASR → keep dim italic.
            const isTargetStream = this.sourceProvisionalText || this.provider === 'qwen';
            const cls = isTargetStream ? 'seg-translated' : 'seg-provisional';
            html += `<div class="seg-block"><div class="${cls}">${this._esc(this.provisionalText)}</div></div>`;
        }

        this.contentEl.innerHTML = html;
        // #transcript-content is the scroller since the activity-shell redesign
        // (its parent #transcript-container is overflow:hidden). Scroll whichever
        // actually overflows so this stays correct if the layout shifts again.
        const parent = this.container.parentElement;
        const scroller = (this.container.scrollHeight > this.container.clientHeight || !parent)
            ? this.container : parent;
        this._smartScroll(scroller);
    }

    /**
     * Meeting view: one row per utterance — [speaker | source | translation].
     * Rows share one scroller so the English and Japanese of a sentence stay
     * on the same line. Speaker cell is clickable to rename.
     */
    _renderDual() {
        const oldScroller = this.contentEl.querySelector('.rows');
        const scrollState = oldScroller ? this._getScrollState(oldScroller) : { nearBottom: true, scrollTop: 0 };

        let html = '<div class="rows-head"><div></div><div>Original</div><div>翻訳</div></div>';
        let lastSpeaker = null;

        const row = (speaker, src, tgt, extraCls) => {
            const ci = speaker ? this._speakerColorIndex(speaker) : 'x';
            let spk = '';
            if (speaker && speaker !== lastSpeaker) {
                spk = `<span class="spk-name" data-speaker="${this._esc(String(speaker))}" title="クリックで名前を変える">${this._esc(this.speakerName(speaker))}</span>`;
            }
            if (speaker) lastSpeaker = speaker;
            return `<div class="row spk-${ci}${extraCls}">`
                + `<div class="cell-spk">${spk}</div>`
                + `<div class="cell-src">${src}</div>`
                + `<div class="cell-tgt">${tgt}</div>`
                + `</div>`;
        };

        for (const seg of this.segments) {
            if (seg.status === 'translated' && seg.translation) {
                const low = (seg.confidence !== null && seg.confidence !== undefined && seg.confidence < 0.7) ? ' low-confidence' : '';
                html += row(seg.speaker, this._esc(seg.original || ''), `<span class="${low}">${this._esc(seg.translation)}</span>`, '');
            } else if (seg.status === 'original' && seg.original) {
                html += row(seg.speaker, this._esc(seg.original), '<span class="pending">…</span>', ' is-pending');
            }
        }

        // Provisional: Soniox puts source ASR in provisionalText; OpenAI splits
        // source (sourceProvisionalText) and target (provisionalText).
        if (this.sourceProvisionalText || this.provisionalText) {
            const usingOpenAi = this.provider === 'openai';
            const srcText = usingOpenAi ? this.sourceProvisionalText : this.provisionalText;
            const tgtText = usingOpenAi ? this.provisionalText : '';
            html += row(
                this.provisionalSpeaker,
                srcText ? `<span class="pending">${this._esc(srcText)}</span>` : '',
                `<span class="pending">${tgtText ? this._esc(tgtText) : '…'}</span>`,
                ' is-pending'
            );
        }

        this.contentEl.innerHTML = `<div class="rows">${html}</div>`;

        const scroller = this.contentEl.querySelector('.rows');
        if (scroller) {
            scroller.scrollTop = scrollState.nearBottom ? scroller.scrollHeight : scrollState.scrollTop;
        }
    }

    _getScrollState(el) {
        return {
            nearBottom: (el.scrollHeight - el.scrollTop - el.clientHeight) < 100,
            scrollTop: el.scrollTop
        };
    }

    _smartScroll(el) {
        const isNearBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) < 100;
        if (isNearBottom) {
            el.scrollTop = el.scrollHeight;
        }
    }

    _trimSegments() {
        let totalLen = 0;
        for (const seg of this.segments) {
            totalLen += (seg.translation || seg.original || '').length;
        }
        while (totalLen > this.maxChars && this.segments.length > 2) {
            const removed = this.segments.shift();
            totalLen -= (removed.translation || removed.original || '').length;
        }
    }

    /**
     * Remove stale original segments that never received translation.
     * - Originals older than 10s are removed
     * - Max 3 pending originals allowed (oldest dropped)
     */
    _cleanupStaleOriginals() {
        const now = Date.now();
        const STALE_MS = 10000; // 10 seconds
        const MAX_PENDING = 3;

        // Remove originals older than STALE_MS
        this.segments = this.segments.filter(seg => {
            if (seg.status === 'original' && (now - seg.createdAt) > STALE_MS) {
                return false; // drop stale
            }
            return true;
        });

        // If still too many pending originals, drop oldest
        let pending = this.segments.filter(s => s.status === 'original');
        while (pending.length > MAX_PENDING) {
            const oldest = pending.shift();
            const idx = this.segments.indexOf(oldest);
            if (idx !== -1) this.segments.splice(idx, 1);
        }
    }

    _esc(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    /**
     * Get language flag emoji + code
     */
    _langEmoji(langCode) {
        const flags = {
            'en': '🇬🇧', 'ja': '🇯🇵', 'ko': '🇰🇷', 'zh': '🇨🇳',
            'vi': '🇻🇳', 'fr': '🇫🇷', 'de': '🇩🇪', 'es': '🇪🇸',
            'th': '🇹🇭', 'id': '🇮🇩', 'pt': '🇵🇹', 'ru': '🇷🇺',
            'ar': '🇸🇦', 'hi': '🇮🇳', 'it': '🇮🇹', 'nl': '🇳🇱',
            'pl': '🇵🇱', 'tr': '🇹🇷', 'sv': '🇸🇪', 'da': '🇩🇰',
            'no': '🇳🇴', 'fi': '🇫🇮', 'el': '🇬🇷', 'cs': '🇨🇿',
            'ro': '🇷🇴', 'hu': '🇭🇺', 'uk': '🇺🇦', 'he': '🇮🇱',
            'ms': '🇲🇾', 'tl': '🇵🇭', 'bn': '🇧🇩', 'ta': '🇱🇰',
        };
        const flag = flags[langCode] || '🌐';
        return `${flag} ${langCode.toUpperCase()}`;
    }
}
