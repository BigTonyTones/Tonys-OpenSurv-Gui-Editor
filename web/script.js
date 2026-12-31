// ===== Application State =====
const state = {
    config: {
        essentials: {
            disable_autorotation: false,
            screens: []
        }
    },
    resolution: { width: 1920, height: 1080 },
    currentScreenIndex: null,
    currentCameraIndex: null,
    currentFilePath: '/etc/opensurv/monitor1.yml',
    editMode: 'add', // 'add' or 'edit'
    screenshots: {}, // url -> filename (with cache-busting query string) mapping
    hasUnsavedChanges: false,
    cameraFilter: 'all' // 'all' | 'active' | 'disabled'
};

const API_BASE = window.location.origin;

// ===== Shared Utilities =====
function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
window.escapeHtml = escapeHtml;

// ===== YAML Parser (OpenSurv monitor1.yml) =====
const YAMLParser = {
    _stripInlineComment(raw) {
        let inSingle = false;
        let inDouble = false;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (ch === '\\' && inDouble) {
                i++;
                continue;
            }
            if (ch === "'" && !inDouble) {
                inSingle = !inSingle;
            } else if (ch === '"' && !inSingle) {
                inDouble = !inDouble;
            } else if (ch === '#' && !inSingle && !inDouble) {
                // Inline comment only when preceded by start or whitespace
                if (i === 0 || /\s/.test(raw[i - 1])) {
                    return raw.slice(0, i).trim();
                }
            }
        }
        return raw.trim();
    },

    _unquote(raw) {
        const cleaned = this._stripInlineComment(raw);
        if (!cleaned) return '';
        if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
            return cleaned.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        }
        if (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) {
            return cleaned.slice(1, -1).replace(/''/g, "'");
        }
        return cleaned;
    },

    _quoteYaml(value) {
        const safe = String(value ?? '').replace(/[\r\n]+/g, ' ');
        return `"${safe.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    },

    _parseBool(raw) {
        const cleaned = this._stripInlineComment(raw).toLowerCase();
        return cleaned === 'true';
    },

    _parseInt(raw) {
        const cleaned = this._stripInlineComment(raw);
        const parsed = parseInt(cleaned, 10);
        return Number.isFinite(parsed) ? parsed : null;
    },

    _parseCoords(raw) {
        const match = raw.match(/\[([^\]]+)\]/);
        if (!match) return null;
        const nums = match[1].split(',').map(n => parseInt(n.trim(), 10));
        if (nums.length === 4 && nums.every(n => Number.isFinite(n))) {
            return nums;
        }
        return null;
    },

    _parseKeyValue(text) {
        const idx = text.indexOf(':');
        if (idx === -1) return null;
        return [text.slice(0, idx).trim(), text.slice(idx + 1).trim()];
    },

    _applyStreamProperty(stream, key, rawValue) {
        switch (key) {
            case 'alternate_url': {
                const altUrl = this._unquote(rawValue);
                if (altUrl && !stream.alternate_urls.includes(altUrl)) {
                    stream.alternate_urls.push(altUrl);
                }
                return true;
            }
            case 'disabled':
                stream.disabled = this._parseBool(rawValue);
                return true;
            case 'imageurl':
                stream.imageurl = this._parseBool(rawValue);
                return true;
            case 'showontop':
                stream.showontop = this._parseBool(rawValue);
                return true;
            case 'enableaudio':
                stream.enableaudio = this._parseBool(rawValue);
                return true;
            case 'probe_timeout':
                stream.probe_timeout = this._parseInt(rawValue);
                return true;
            case 'timeout_waiting_for_init_stream':
                stream.timeout_waiting_for_init_stream = this._parseInt(rawValue);
                return true;
            case 'freeform_advanced_mpv_options': {
                const opts = this._unquote(rawValue);
                if (opts) stream.freeform_advanced_mpv_options = opts;
                return true;
            }
            case 'force_coordinates': {
                const coords = this._parseCoords(rawValue);
                if (coords) stream.force_coordinates = coords;
                return true;
            }
            default:
                return false;
        }
    },

    parse(yamlText) {
        try {
            const config = {
                essentials: {
                    disable_autorotation: false,
                    screens: []
                }
            };

            const lines = String(yamlText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
            let currentScreen = null;
            let currentStream = null;
            let inEssentials = false;
            let inScreens = false;
            let lastComment = null;

            for (let i = 0; i < lines.length; i++) {
                const trimmed = lines[i].trim();

                if (trimmed === '') continue;

                // Stop parsing when we hit the OpenSurv documentation/tutorial section
                if (trimmed.includes('What follows is documentation')) {
                    break;
                }

                // Skip visual divider banner comments (###)
                if (trimmed.startsWith('#') && trimmed.includes('###')) {
                    if (currentScreen && trimmed.startsWith('#####')) {
                        break;
                    }
                    continue;
                }

                // Special handling for disabled (commented) streams & commented alternate URLs
                if (currentScreen && trimmed.startsWith('#')) {
                    // Strip one or more leading '#' to recover from legacy double-commented lines
                    const content = trimmed.replace(/^#+\s*/, '');
                    let handledAsStreamData = false;

                    // Case 1: Commented-out stream start
                    if (content.startsWith('- url:')) {
                        const url = this._unquote(content.slice(6));
                        if (url) {
                            // Ignore placeholder/tutorial URLs
                            if (url.includes('://@') || url.includes(':suffix') || url.includes('<user>') || url.includes('<ip')) {
                                lastComment = null;
                                handledAsStreamData = true;
                            } else {
                                currentStream = {
                                    name: lastComment || null,
                                    url: url,
                                    alternate_urls: [],
                                    imageurl: null,
                                    showontop: null,
                                    enableaudio: null,
                                    probe_timeout: null,
                                    timeout_waiting_for_init_stream: null,
                                    freeform_advanced_mpv_options: null,
                                    force_coordinates: null,
                                    disabled: true
                                };
                                currentScreen.streams.push(currentStream);
                                lastComment = null;
                                handledAsStreamData = true;
                            }
                        }
                    } else if (currentStream) {
                        const kv = this._parseKeyValue(content);
                        if (kv) {
                            const [key, rawValue] = kv;
                            if (key === 'alternate_url' || currentStream.disabled) {
                                handledAsStreamData = this._applyStreamProperty(currentStream, key, rawValue);
                            }
                        }
                    }

                    if (handledAsStreamData) continue;
                }

                // Capture comments for resolution metadata or camera names
                if (trimmed.startsWith('#')) {
                    const commentText = trimmed.substring(1).trim();
                    const resMatch = commentText.match(/^Resolution:\s*(\d+)x(\d+)/i);
                    if (resMatch) {
                        state.resolution = {
                            width: parseInt(resMatch[1], 10),
                            height: parseInt(resMatch[2], 10)
                        };
                    } else if (currentScreen && commentText) {
                        lastComment = commentText;
                    }
                    continue;
                }

                if (trimmed === 'essentials:') {
                    inEssentials = true;
                    continue;
                }

                if (inEssentials && trimmed.startsWith('disable_autorotation:')) {
                    const kv = this._parseKeyValue(trimmed);
                    if (kv) config.essentials.disable_autorotation = this._parseBool(kv[1]);
                    continue;
                }

                if (trimmed === 'screens:') {
                    inScreens = true;
                    continue;
                }

                // New screen ("- streams:" or "- streams: []")
                if (inScreens && /^-\s*streams:\s*(\[\])?$/.test(trimmed)) {
                    currentScreen = {
                        streams: [],
                        duration: null,
                        nr_of_columns: null,
                        rotate90: null,
                        disable_probing_for_all_streams: null
                    };
                    config.essentials.screens.push(currentScreen);
                    currentStream = null;
                    lastComment = null;
                    continue;
                }

                // Active stream start
                if (currentScreen && trimmed.startsWith('- url:')) {
                    const url = this._unquote(trimmed.slice(6));
                    if (url) {
                        currentStream = {
                            name: lastComment || null,
                            url: url,
                            alternate_urls: [],
                            imageurl: null,
                            showontop: null,
                            enableaudio: null,
                            probe_timeout: null,
                            timeout_waiting_for_init_stream: null,
                            freeform_advanced_mpv_options: null,
                            force_coordinates: null,
                            disabled: false
                        };
                        currentScreen.streams.push(currentStream);
                        lastComment = null;
                    }
                    continue;
                }

                // Key-value properties for stream or screen
                const kv = this._parseKeyValue(trimmed);
                if (!kv) continue;
                const [key, rawValue] = kv;

                if (currentStream && this._applyStreamProperty(currentStream, key, rawValue)) {
                    continue;
                }

                if (currentScreen) {
                    if (key === 'duration') {
                        currentScreen.duration = this._parseInt(rawValue);
                        currentStream = null;
                    } else if (key === 'nr_of_columns') {
                        currentScreen.nr_of_columns = this._parseInt(rawValue);
                        currentStream = null;
                    } else if (key === 'rotate90') {
                        currentScreen.rotate90 = this._parseBool(rawValue);
                        currentStream = null;
                    } else if (key === 'disable_probing_for_all_streams') {
                        currentScreen.disable_probing_for_all_streams = this._parseBool(rawValue);
                        currentStream = null;
                    }
                }
            }

            return config;
        } catch (error) {
            console.error('Error parsing YAML:', error);
            throw new Error('Failed to parse YAML file');
        }
    },

    stringify(config) {
        let yaml = '#THIS IS A YAML FILE, INDENTATION IS IMPORTANT. ALSO DO NOT USE TABS FOR INDENTATION, BUT USE SPACES\n';
        yaml += `# Resolution: ${state.resolution.width}x${state.resolution.height}\n\n`;
        yaml += 'essentials:\n';
        yaml += `  disable_autorotation: ${config.essentials.disable_autorotation ? 'True' : 'False'}\n\n`;
        yaml += '  screens:\n';

        config.essentials.screens.forEach((screen) => {
            const hasActiveStreams = screen.streams.some(s => !s.disabled);
            yaml += hasActiveStreams ? '    - streams:\n' : '    - streams: []\n';

            screen.streams.forEach((stream) => {
                if (stream.name) {
                    const cleanName = String(stream.name).replace(/[\r\n]+/g, ' ').trim();
                    if (cleanName) {
                        yaml += `#${cleanName}\n`;
                    }
                }

                let sb = '';
                sb += `        - url: ${this._quoteYaml(stream.url)}\n`;

                if (stream.alternate_urls && stream.alternate_urls.length > 0) {
                    stream.alternate_urls.forEach(altUrl => {
                        if (altUrl && altUrl.trim()) {
                            sb += `#         alternate_url: ${this._quoteYaml(altUrl.trim())}\n`;
                        }
                    });
                }

                if (stream.imageurl !== null && stream.imageurl !== undefined) {
                    sb += `          imageurl: ${stream.imageurl ? 'true' : 'false'}\n`;
                }

                if (stream.force_coordinates && stream.force_coordinates.length === 4) {
                    sb += `          force_coordinates: [${stream.force_coordinates.join(', ')}]\n`;
                }

                if (stream.showontop !== null && stream.showontop !== undefined) {
                    sb += `          showontop: ${stream.showontop ? 'True' : 'False'}\n`;
                }

                if (stream.enableaudio !== null && stream.enableaudio !== undefined) {
                    sb += `          enableaudio: ${stream.enableaudio ? 'True' : 'False'}\n`;
                }

                if (stream.probe_timeout) {
                    sb += `          probe_timeout: ${stream.probe_timeout}\n`;
                }

                if (stream.timeout_waiting_for_init_stream) {
                    sb += `          timeout_waiting_for_init_stream: ${stream.timeout_waiting_for_init_stream}\n`;
                }

                if (stream.freeform_advanced_mpv_options) {
                    sb += `          freeform_advanced_mpv_options: ${this._quoteYaml(stream.freeform_advanced_mpv_options)}\n`;
                }

                // Comment out non-comment lines when disabled (avoid double-commenting alternate_url lines)
                if (stream.disabled) {
                    sb = sb.split('\n').map(line => {
                        if (line.trim().length === 0 || line.trimStart().startsWith('#')) return line;
                        return '#' + line;
                    }).join('\n');
                }

                yaml += sb;
            });

            if (screen.duration) {
                yaml += `      duration: ${screen.duration}\n`;
            }
            if (screen.nr_of_columns) {
                yaml += `      nr_of_columns: ${screen.nr_of_columns}\n`;
            }
            if (screen.rotate90 !== null && screen.rotate90 !== undefined) {
                yaml += `      rotate90: ${screen.rotate90 ? 'True' : 'False'}\n`;
            }
            if (screen.disable_probing_for_all_streams !== null && screen.disable_probing_for_all_streams !== undefined) {
                yaml += `      disable_probing_for_all_streams: ${screen.disable_probing_for_all_streams ? 'True' : 'False'}\n`;
            }

            yaml += '\n';
        });

        return yaml;
    }
};

// ===== Toast Notifications =====
function showToast(title, message, type = 'info') {
    const container = document.getElementById('toastContainer');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast ${type}`;

    const icons = {
        success: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>',
        error: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
        warning: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
        info: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#3b82f6" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>'
    };

    toast.innerHTML = `
        <div class="toast-icon">${icons[type] || icons.info}</div>
        <div class="toast-content">
            <div class="toast-title">${escapeHtml(title)}</div>
            <div class="toast-message">${escapeHtml(message)}</div>
        </div>
    `;

    container.appendChild(toast);

    setTimeout(() => {
        toast.style.animation = 'slideInRight 0.3s reverse';
        setTimeout(() => toast.remove(), 300);
    }, 3500);
}

// ===== Change Tracking =====
function markAsChanged() {
    state.hasUnsavedChanges = true;
    promptToSave();
}

function promptToSave() {
    if (!state.hasUnsavedChanges) return;

    const notification = document.getElementById('unsavedNotification');
    if (notification) {
        notification.classList.add('show');
    }
    const saveBtn = document.getElementById('saveBtn');
    if (saveBtn) saveBtn.classList.add('has-unsaved');
}

function clearChangedFlag() {
    state.hasUnsavedChanges = false;
    const notification = document.getElementById('unsavedNotification');
    if (notification) {
        notification.classList.remove('show');
    }
    const saveBtn = document.getElementById('saveBtn');
    if (saveBtn) saveBtn.classList.remove('has-unsaved');
}

// ===== Clipboard Utility =====
async function copyToClipboard(text, btnElement) {
    const showSuccess = () => {
        if (!btnElement) return;
        if (btnElement._copyTimer) {
            clearTimeout(btnElement._copyTimer);
        } else {
            btnElement._originalHtml = btnElement.innerHTML;
            btnElement._originalClass = btnElement.className;
        }

        btnElement.classList.add('copied');
        btnElement.innerHTML = `
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" style="margin-right:4px;">
                <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
            Copied
        `;

        btnElement._copyTimer = setTimeout(() => {
            btnElement.className = btnElement._originalClass;
            btnElement.innerHTML = btnElement._originalHtml;
            delete btnElement._copyTimer;
        }, 2000);
    };

    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            showSuccess();
            return;
        }

        const textArea = document.createElement('textarea');
        textArea.value = text;
        textArea.style.position = 'fixed';
        textArea.style.left = '-9999px';
        textArea.style.top = '0';
        document.body.appendChild(textArea);

        textArea.focus();
        textArea.select();

        const successful = document.execCommand('copy');
        document.body.removeChild(textArea);

        if (successful) {
            showSuccess();
        } else {
            throw new Error('execCommand fallback failed');
        }
    } catch (err) {
        console.error('Failed to copy text:', err);
        showToast('Error', 'Failed to copy to clipboard: ' + err.message, 'error');
    }
}

// ===== UI Rendering =====
function renderScreensList() {
    const screensList = document.getElementById('screensList');
    if (!screensList) return;
    screensList.innerHTML = '';

    const fragment = document.createDocumentFragment();
    state.config.essentials.screens.forEach((screen, index) => {
        const screenTab = document.createElement('button');
        screenTab.type = 'button';
        screenTab.className = `screen-tab ${state.currentScreenIndex === index ? 'active' : ''}`;
        screenTab.title = `${screen.streams.length} camera(s)`;
        screenTab.innerHTML = `Screen ${index + 1} <span class="screen-tab-count">(${screen.streams.length})</span>`;

        screenTab.addEventListener('click', () => selectScreen(index));
        fragment.appendChild(screenTab);
    });
    screensList.appendChild(fragment);
}

function renderCamerasList() {
    const camerasList = document.getElementById('camerasList');
    if (!camerasList) return;
    camerasList.innerHTML = '';

    if (state.currentScreenIndex === null) return;

    const screen = state.config.essentials.screens[state.currentScreenIndex];
    if (!screen) return;

    // Update filter counts
    const totalCount = screen.streams.length;
    const disabledCount = screen.streams.filter(s => s.disabled).length;
    const activeCount = totalCount - disabledCount;
    const countAllEl = document.getElementById('countAll');
    const countActiveEl = document.getElementById('countActive');
    const countDisabledEl = document.getElementById('countDisabled');
    if (countAllEl) countAllEl.textContent = totalCount;
    if (countActiveEl) countActiveEl.textContent = activeCount;
    if (countDisabledEl) countDisabledEl.textContent = disabledCount;

    if (totalCount === 0) {
        camerasList.innerHTML = `
            <div class="empty-cameras-state">
                <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                    <circle cx="12" cy="13" r="4"/>
                </svg>
                <p>No cameras configured on this screen yet. Click <strong>Add Camera</strong> to add a stream.</p>
            </div>
        `;
        return;
    }

    const filteredEntries = screen.streams
        .map((stream, index) => ({ stream, index }))
        .filter(({ stream }) => {
            if (state.cameraFilter === 'active') return !stream.disabled;
            if (state.cameraFilter === 'disabled') return Boolean(stream.disabled);
            return true;
        });

    if (filteredEntries.length === 0) {
        camerasList.innerHTML = `
            <div class="empty-cameras-state">
                <p>No ${escapeHtml(state.cameraFilter)} cameras on this screen.</p>
            </div>
        `;
        return;
    }

    const fragment = document.createDocumentFragment();

    filteredEntries.forEach(({ stream, index }) => {
        try {
            const card = document.createElement('article');
            card.className = `camera-card ${stream.disabled ? 'disabled' : ''}`;

            const badges = [];

            let sizeLabel = 'Auto Grid';
            if (Array.isArray(stream.force_coordinates) && stream.force_coordinates.length === 4) {
                const [x1, y1, x2, y2] = stream.force_coordinates;
                sizeLabel = `${x2 - x1}×${y2 - y1}`;
                badges.push(`<span class="camera-badge mono">[${x1}, ${y1}, ${x2}, ${y2}]</span>`);
            }

            // Build overlay feature buttons shown on top of the camera image only when enabled
            const featureButtons = [];
            if (stream.enableaudio) {
                featureButtons.push(`
                    <button type="button" class="media-pill media-feature-btn audio" data-feature="audio" title="Audio enabled — click to disable">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                            <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
                            <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
                        </svg>
                        Audio
                    </button>
                `);
            }
            if (stream.showontop) {
                featureButtons.push(`
                    <button type="button" class="media-pill media-feature-btn ontop" data-feature="showontop" title="Always on Top enabled — click to disable">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <rect x="2" y="3" width="20" height="14" rx="2"/>
                            <rect x="12" y="9" width="7" height="5" rx="1" fill="currentColor" stroke="none"/>
                        </svg>
                        Always on Top
                    </button>
                `);
            }
            if (stream.imageurl) {
                featureButtons.push(`
                    <button type="button" class="media-pill media-feature-btn imageurl" data-feature="imageurl" title="Static Image URL enabled — click to edit">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
                            <circle cx="8.5" cy="8.5" r="1.5"/>
                            <polyline points="21 15 16 10 5 21"/>
                        </svg>
                        Image URL
                    </button>
                `);
            }
            if (stream.freeform_advanced_mpv_options) {
                featureButtons.push(`
                    <button type="button" class="media-pill media-feature-btn mpv" data-feature="edit" title="MPV Options: ${escapeHtml(stream.freeform_advanced_mpv_options)} — click to edit">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <polyline points="4 17 10 11 4 5"/>
                            <line x1="12" y1="19" x2="20" y2="19"/>
                        </svg>
                        MPV Options
                    </button>
                `);
            }
            if (stream.probe_timeout || stream.timeout_waiting_for_init_stream) {
                const timeoutParts = [];
                if (stream.probe_timeout) timeoutParts.push(`Probe ${stream.probe_timeout}s`);
                if (stream.timeout_waiting_for_init_stream) timeoutParts.push(`Init ${stream.timeout_waiting_for_init_stream}s`);
                featureButtons.push(`
                    <button type="button" class="media-pill media-feature-btn timeout" data-feature="edit" title="${escapeHtml(timeoutParts.join(' • '))} — click to edit">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <circle cx="12" cy="12" r="9"/>
                            <polyline points="12 7 12 12 15 15"/>
                        </svg>
                        ${escapeHtml(timeoutParts.join(' / '))}
                    </button>
                `);
            }
            if (stream.alternate_urls && stream.alternate_urls.length > 0) {
                const altCount = stream.alternate_urls.length;
                featureButtons.push(`
                    <button type="button" class="media-pill media-feature-btn alturls" data-feature="edit" title="${altCount} saved alternate URL${altCount > 1 ? 's' : ''} — click to manage">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <polyline points="17 1 21 5 17 9"/>
                            <path d="M3 11V9a4 4 0 0 1 4-4h14"/>
                            <polyline points="7 23 3 19 7 15"/>
                            <path d="M21 13v2a4 4 0 0 1-4 4H3"/>
                        </svg>
                        ${altCount} Alt URL${altCount > 1 ? 's' : ''}
                    </button>
                `);
            }

            const displayName = stream.name || `Camera ${index + 1}`;
            const urlToDisplay = stream.url || 'No URL';
            const screenshot = state.screenshots && state.screenshots[stream.url] ? state.screenshots[stream.url] : null;

            const safeDisplayName = escapeHtml(displayName);
            const safeUrl = escapeHtml(urlToDisplay);

            const mediaHtml = screenshot
                ? `<img src="/screenshots/${encodeURI(screenshot)}" class="camera-preview" alt="${safeDisplayName}" loading="lazy">`
                : `<div class="camera-media-placeholder">
                       <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                           <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                           <circle cx="12" cy="13" r="4"/>
                       </svg>
                       <span>No preview</span>
                   </div>`;

            card.innerHTML = `
                <div class="camera-media">
                    ${mediaHtml}
                    <div class="camera-media-overlay">
                        <div class="camera-media-top">
                            <span class="media-pill">
                                <span class="status-dot ${stream.disabled ? 'off' : ''}"></span>
                                ${stream.disabled ? 'Disabled' : 'Active'}
                            </span>
                            <span class="media-pill mono">${escapeHtml(sizeLabel)}</span>
                        </div>
                        ${featureButtons.length > 0 ? `<div class="camera-media-bottom">${featureButtons.join('')}</div>` : ''}
                    </div>
                </div>
                <div class="camera-body">
                    <div class="camera-header">
                        <div class="camera-name" title="${safeDisplayName}">${safeDisplayName}</div>
                        <label class="toggle-label compact-toggle" title="${stream.disabled ? 'Enable camera' : 'Disable camera'}">
                            <input type="checkbox" class="toggle-input camera-enable-toggle" data-index="${index}" ${!stream.disabled ? 'checked' : ''}>
                            <span class="toggle-slider compact-slider"></span>
                        </label>
                    </div>
                    <div class="url-row camera-body-dim">
                        <span class="url-text" title="${safeUrl}">${safeUrl}</span>
                        <button type="button" class="copy-url-btn" title="Copy stream URL">Copy</button>
                    </div>
                    <div class="camera-footer">
                        <div class="camera-details camera-body-dim">${badges.join('')}</div>
                        <div class="camera-actions">
                            <button type="button" class="camera-action-btn play" data-index="${index}" title="Play in VLC">
                                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                    <polygon points="5 3 19 12 5 21 5 3"/>
                                </svg>
                            </button>
                            <button type="button" class="camera-action-btn edit" data-index="${index}" title="Edit camera">
                                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                                </svg>
                            </button>
                            <button type="button" class="camera-action-btn delete" data-index="${index}" title="Delete camera">
                                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                    <polyline points="3 6 5 6 21 6"/>
                                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                                </svg>
                            </button>
                        </div>
                    </div>
                </div>
            `;

            const copyBtn = card.querySelector('.copy-url-btn');
            if (copyBtn) {
                copyBtn.addEventListener('click', () => copyToClipboard(stream.url || '', copyBtn));
            }
            const playBtn = card.querySelector('.camera-action-btn.play');
            if (playBtn) {
                playBtn.addEventListener('click', () => playInVLC(index));
            }
            const editBtn = card.querySelector('.camera-action-btn.edit');
            if (editBtn) {
                editBtn.addEventListener('click', () => editCamera(index));
            }
            const deleteBtn = card.querySelector('.camera-action-btn.delete');
            if (deleteBtn) {
                deleteBtn.addEventListener('click', () => deleteCamera(index));
            }
            const enableToggle = card.querySelector('.camera-enable-toggle');
            if (enableToggle) {
                enableToggle.addEventListener('change', (e) => {
                    stream.disabled = !e.target.checked;
                    markAsChanged();
                    renderCamerasList();
                    showToast('Camera Updated', `${stream.name || `Camera ${index + 1}`} ${e.target.checked ? 'enabled' : 'disabled'}`, 'success');
                });
            }

            // Feature overlay buttons on the camera image
            card.querySelectorAll('.media-feature-btn').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const feature = btn.dataset.feature;
                    const camLabel = stream.name || `Camera ${index + 1}`;
                    if (feature === 'audio') {
                        stream.enableaudio = false;
                        markAsChanged();
                        renderCamerasList();
                        showToast('Audio Disabled', `Disabled audio on ${camLabel}`, 'info');
                    } else if (feature === 'showontop') {
                        stream.showontop = false;
                        markAsChanged();
                        renderCamerasList();
                        showToast('Always on Top Disabled', `Disabled Always on Top on ${camLabel}`, 'info');
                    } else {
                        editCamera(index);
                    }
                });
            });

            fragment.appendChild(card);
        } catch (err) {
            console.error('Error rendering camera card:', err);
            const errorCard = document.createElement('div');
            errorCard.className = 'camera-card';
            errorCard.style.borderColor = 'var(--danger-color)';
            errorCard.innerHTML = `<div style="padding: 1rem; color: var(--danger-color);">Error rendering camera ${index + 1}</div>`;
            fragment.appendChild(errorCard);
        }
    });

    camerasList.appendChild(fragment);
}

function selectScreen(index) {
    state.currentScreenIndex = index;
    renderScreensList();
    renderScreenEditor();
    renderCamerasList();
    checkExistingScreenshots();
}

function renderScreenEditor() {
    const welcomeScreen = document.getElementById('welcomeScreen');
    const screenEditor = document.getElementById('screenEditor');

    if (state.currentScreenIndex === null || !state.config.essentials.screens[state.currentScreenIndex]) {
        welcomeScreen.style.display = 'flex';
        screenEditor.style.display = 'none';
        return;
    }

    welcomeScreen.style.display = 'none';
    screenEditor.style.display = 'block';

    const screen = state.config.essentials.screens[state.currentScreenIndex];

    document.getElementById('currentFilePath').textContent = state.currentFilePath;
    document.getElementById('screenDuration').value = screen.duration || '';
    document.getElementById('screenColumns').value = screen.nr_of_columns || '';
    document.getElementById('screenRotate90').checked = Boolean(screen.rotate90);
    document.getElementById('screenDisableProbing').checked = Boolean(screen.disable_probing_for_all_streams);
}

// ===== Screen Management =====
function addScreen() {
    const newScreen = {
        streams: [],
        duration: null,
        nr_of_columns: null,
        rotate90: null,
        disable_probing_for_all_streams: null
    };

    state.config.essentials.screens.push(newScreen);
    state.currentScreenIndex = state.config.essentials.screens.length - 1;

    markAsChanged();
    renderScreensList();
    renderScreenEditor();
    renderCamerasList();

    showToast('Screen Added', 'New screen created successfully', 'success');
}

function deleteScreen() {
    if (state.currentScreenIndex === null) return;

    if (confirm('Are you sure you want to delete this screen and all its cameras?')) {
        state.config.essentials.screens.splice(state.currentScreenIndex, 1);

        if (state.config.essentials.screens.length === 0) {
            state.currentScreenIndex = null;
        } else if (state.currentScreenIndex >= state.config.essentials.screens.length) {
            state.currentScreenIndex = state.config.essentials.screens.length - 1;
        }

        markAsChanged();
        renderScreensList();
        renderScreenEditor();
        renderCamerasList();

        showToast('Screen Deleted', 'Screen removed successfully', 'success');
    }
}

function updateScreenSettings(triggerChanged = false) {
    if (state.currentScreenIndex === null) return;

    const screen = state.config.essentials.screens[state.currentScreenIndex];
    if (!screen) return;

    const duration = parseInt(document.getElementById('screenDuration').value, 10);
    const columns = parseInt(document.getElementById('screenColumns').value, 10);

    screen.duration = Number.isFinite(duration) && duration > 0 ? duration : null;
    screen.nr_of_columns = Number.isFinite(columns) && columns > 0 ? columns : null;
    screen.rotate90 = document.getElementById('screenRotate90').checked || null;
    screen.disable_probing_for_all_streams = document.getElementById('screenDisableProbing').checked || null;

    if (triggerChanged) {
        markAsChanged();
    }
}

// ===== Camera Management =====
let currentAlternateUrls = [];

function openCameraModal(mode = 'add', cameraIndex = null) {
    state.editMode = mode;
    state.currentCameraIndex = cameraIndex;

    const modal = document.getElementById('cameraModal');
    const modalTitle = document.getElementById('modalTitle');

    modalTitle.textContent = mode === 'add' ? 'Add Camera' : 'Edit Camera';

    // Reset form
    currentAlternateUrls = [];
    document.getElementById('cameraName').value = '';
    document.getElementById('cameraUrl').value = '';
    document.getElementById('alternateUrlsList').innerHTML = '';
    document.getElementById('alternateUrlSection').style.display = 'none';
    document.getElementById('cameraImageUrl').checked = false;
    document.getElementById('cameraShowOnTop').checked = false;
    document.getElementById('cameraEnableAudio').checked = false;
    document.getElementById('cameraProbeTimeout').value = '';
    document.getElementById('cameraInitTimeout').value = '';
    document.getElementById('cameraMpvOptions').value = '';
    document.getElementById('cameraForceCoords').checked = false;
    document.getElementById('coordX1').value = '';
    document.getElementById('coordY1').value = '';
    document.getElementById('coordX2').value = '';
    document.getElementById('coordY2').value = '';
    document.getElementById('coordsSection').style.display = 'none';
    document.getElementById('cameraEnabled').checked = true;

    if (mode === 'edit' && cameraIndex !== null) {
        const screen = state.config.essentials.screens[state.currentScreenIndex];
        const camera = screen.streams[cameraIndex];

        document.getElementById('cameraName').value = camera.name || '';
        document.getElementById('cameraUrl').value = camera.url || '';

        currentAlternateUrls = camera.alternate_urls ? [...camera.alternate_urls] : [];

        if (currentAlternateUrls.length > 0) {
            renderAlternateUrlsList();
            document.getElementById('alternateUrlSection').style.display = 'block';
        }

        document.getElementById('cameraImageUrl').checked = Boolean(camera.imageurl);
        document.getElementById('cameraShowOnTop').checked = Boolean(camera.showontop);
        document.getElementById('cameraEnableAudio').checked = Boolean(camera.enableaudio);
        document.getElementById('cameraProbeTimeout').value = camera.probe_timeout || '';
        document.getElementById('cameraInitTimeout').value = camera.timeout_waiting_for_init_stream || '';
        document.getElementById('cameraMpvOptions').value = camera.freeform_advanced_mpv_options || '';

        if (camera.force_coordinates && camera.force_coordinates.length === 4) {
            document.getElementById('cameraForceCoords').checked = true;
            document.getElementById('coordsSection').style.display = 'block';
            document.getElementById('coordX1').value = camera.force_coordinates[0];
            document.getElementById('coordY1').value = camera.force_coordinates[1];
            document.getElementById('coordX2').value = camera.force_coordinates[2];
            document.getElementById('coordY2').value = camera.force_coordinates[3];
        }

        document.getElementById('cameraEnabled').checked = camera.disabled !== true;
    }

    modal.classList.add('active');
}

function closeCameraModal() {
    document.getElementById('cameraModal').classList.remove('active');
}

function saveCamera() {
    const url = document.getElementById('cameraUrl').value.trim();

    if (!url) {
        showToast('Validation Error', 'Stream URL is required', 'error');
        return;
    }

    let forceCoordinates = null;
    if (document.getElementById('cameraForceCoords').checked) {
        const x1 = parseInt(document.getElementById('coordX1').value, 10);
        const y1 = parseInt(document.getElementById('coordY1').value, 10);
        const x2 = parseInt(document.getElementById('coordX2').value, 10);
        const y2 = parseInt(document.getElementById('coordY2').value, 10);

        if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
            showToast('Validation Error', 'Please enter all four coordinates (X1, Y1, X2, Y2)', 'error');
            return;
        }
        if (x1 < 0 || y1 < 0 || x2 <= x1 || y2 <= y1) {
            showToast('Validation Error', 'Coordinates must satisfy X1 >= 0, Y1 >= 0, X2 > X1, and Y2 > Y1', 'error');
            return;
        }
        forceCoordinates = [x1, y1, x2, y2];
    }

    const probeTimeout = parseInt(document.getElementById('cameraProbeTimeout').value, 10);
    const initTimeout = parseInt(document.getElementById('cameraInitTimeout').value, 10);
    const cameraName = document.getElementById('cameraName').value.trim();

    const camera = {
        name: cameraName || null,
        url: url,
        alternate_urls: currentAlternateUrls.filter(u => u && u.trim()),
        imageurl: document.getElementById('cameraImageUrl').checked || null,
        showontop: document.getElementById('cameraShowOnTop').checked || null,
        enableaudio: document.getElementById('cameraEnableAudio').checked || null,
        probe_timeout: Number.isFinite(probeTimeout) && probeTimeout > 0 ? probeTimeout : null,
        timeout_waiting_for_init_stream: Number.isFinite(initTimeout) && initTimeout > 0 ? initTimeout : null,
        freeform_advanced_mpv_options: document.getElementById('cameraMpvOptions').value.trim() || null,
        force_coordinates: forceCoordinates,
        disabled: !document.getElementById('cameraEnabled').checked
    };

    const screen = state.config.essentials.screens[state.currentScreenIndex];

    if (state.editMode === 'add') {
        screen.streams.push(camera);
        showToast('Camera Added', 'Camera added successfully', 'success');
    } else {
        screen.streams[state.currentCameraIndex] = camera;
        showToast('Camera Updated', 'Camera updated successfully', 'success');
    }

    markAsChanged();
    closeCameraModal();
    renderCamerasList();
    renderScreensList();
    checkExistingScreenshots();
}

function editCamera(index) {
    openCameraModal('edit', index);
}

async function playInVLC(index) {
    if (state.currentScreenIndex === null) return;

    const screen = state.config.essentials.screens[state.currentScreenIndex];
    const camera = screen.streams[index];

    try {
        const response = await fetch(`${API_BASE}/api/play-vlc`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: camera.url })
        });

        const data = await response.json();

        if (data.success) {
            showToast('Opening VLC', `Playing ${camera.name || 'camera stream'} in VLC`, 'success');
        } else {
            throw new Error(data.error || 'Failed to open VLC');
        }
    } catch (error) {
        console.error('Error opening VLC:', error);
        showToast('VLC Error', error.message || 'Failed to open stream in VLC. Make sure VLC is installed.', 'error');
    }
}

function deleteCamera(index) {
    if (confirm('Are you sure you want to delete this camera?')) {
        const screen = state.config.essentials.screens[state.currentScreenIndex];
        screen.streams.splice(index, 1);
        markAsChanged();
        renderCamerasList();
        renderScreensList();
        showToast('Camera Deleted', 'Camera removed successfully', 'success');
    }
}

// ===== Settings Management =====
async function openSettingsModal() {
    const modal = document.getElementById('settingsModal');
    const autoStartToggle = document.getElementById('autoStartToggle');
    const portInput = document.getElementById('serverPort');

    autoStartToggle.disabled = false;
    autoStartToggle.parentElement.title = '';

    try {
        const [autoResponse, settingsResponse] = await Promise.all([
            fetch(`${API_BASE}/api/autostart`),
            fetch(`${API_BASE}/api/settings`)
        ]);

        const autoData = await autoResponse.json();
        if (autoData.success) {
            autoStartToggle.checked = Boolean(autoData.enabled);
        } else {
            autoStartToggle.checked = false;
            autoStartToggle.disabled = true;
            autoStartToggle.parentElement.title = autoData.error || 'Auto-start is only supported on Linux/systemd';
        }

        const settingsData = await settingsResponse.json();
        if (settingsData.success) {
            portInput.value = settingsData.settings.port;
            portInput.dataset.originalPort = settingsData.settings.port;
        }
    } catch (error) {
        console.error('Error fetching settings:', error);
    }

    modal.classList.add('active');
    checkForUpdates();
}

function closeSettingsModal() {
    document.getElementById('settingsModal').classList.remove('active');
}

async function saveSettings() {
    const autoStartToggle = document.getElementById('autoStartToggle');
    const portInput = document.getElementById('serverPort');
    const newPort = parseInt(portInput.value, 10);
    const originalPort = parseInt(portInput.dataset.originalPort, 10);

    if (!Number.isFinite(newPort) || newPort < 1 || newPort > 65535) {
        showToast('Invalid Port', 'Server port must be a number between 1 and 65535.', 'error');
        return false;
    }

    try {
        // 1. Save GUI settings (Port)
        const settingsResponse = await fetch(`${API_BASE}/api/settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ port: newPort })
        });
        const settingsData = await settingsResponse.json();
        if (!settingsData.success) throw new Error(settingsData.error);

        // 2. Save Auto-start only on platforms where it is supported
        if (!autoStartToggle.disabled) {
            const autoResp = await fetch(`${API_BASE}/api/autostart`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enable: autoStartToggle.checked })
            });
            const autoResult = await autoResp.json();
            if (!autoResult.success) {
                throw new Error(autoResult.error || 'Failed to update auto-start setting');
            }
        }

        showToast('Settings Saved', 'Your preferences have been updated.', 'success');

        if (Number.isFinite(originalPort) && newPort !== originalPort) {
            const nextUrl = `${window.location.protocol}//${window.location.hostname}:${newPort}`;
            alert(`Port changed to ${newPort}.\n\nPlease restart the OpenSurv GUI server and open:\n${nextUrl}`);
            closeSettingsModal();
            return true;
        }

        closeSettingsModal();
        return false;
    } catch (error) {
        console.error('Error saving settings:', error);
        showToast('Settings Error', error.message, 'error');
        return false;
    }
}

// ===== Backups Management =====
async function openBackupsModal() {
    const modal = document.getElementById('backupsModal');
    const container = document.getElementById('backupsList');

    modal.classList.add('active');
    container.innerHTML = '<div class="loading-state">Loading backups...</div>';

    try {
        const response = await fetch(`${API_BASE}/api/backups`);
        const data = await response.json();

        if (data.success) {
            if (data.backups.length === 0) {
                container.innerHTML = '<div class="loading-state">No backups found yet.</div>';
                return;
            }

            container.innerHTML = '';
            const fragment = document.createDocumentFragment();
            data.backups.forEach(backup => {
                const date = new Date(backup.modified).toLocaleString();
                const size = (backup.size / 1024).toFixed(1) + ' KB';

                const item = document.createElement('div');
                item.className = 'backup-item';
                item.innerHTML = `
                    <div class="backup-info">
                        <div class="backup-name">${escapeHtml(backup.filename)}</div>
                        <div class="backup-meta">${escapeHtml(date)} • ${escapeHtml(size)}</div>
                    </div>
                    <div class="backup-actions">
                        <button type="button" class="btn btn-secondary btn-sm download-backup-btn">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" />
                            </svg>
                            Download
                        </button>
                    </div>
                `;
                item.querySelector('.download-backup-btn').addEventListener('click', () => downloadBackup(backup.filename));
                fragment.appendChild(item);
            });
            container.appendChild(fragment);
        } else {
            throw new Error(data.error);
        }
    } catch (error) {
        console.error('Error loading backups:', error);
        container.innerHTML = `<div class="loading-state" style="color: var(--danger-color);">Error: ${escapeHtml(error.message)}</div>`;
    }
}

async function downloadBackup(filename) {
    try {
        const response = await fetch(`${API_BASE}/api/backups/${encodeURIComponent(filename)}`);
        const data = await response.json();

        if (data.success) {
            const blob = new Blob([data.content], { type: 'text/yaml' });
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            document.body.removeChild(a);
            showToast('Download Started', filename, 'success');
        } else {
            throw new Error(data.error);
        }
    } catch (error) {
        console.error('Error downloading backup:', error);
        showToast('Download Error', error.message, 'error');
    }
}

function closeBackupsModal() {
    document.getElementById('backupsModal').classList.remove('active');
}
window.downloadBackup = downloadBackup;

// ===== File Browser Management =====
let currentBrowserPath = '/etc/opensurv';
let selectedExternalPath = null;

async function openFileBrowser(path = currentBrowserPath) {
    const modal = document.getElementById('fileBrowserModal');
    const listContainer = document.getElementById('fileBrowserList');
    const importBtn = document.getElementById('fileBrowserModalImport');
    const selectedText = document.getElementById('selectedFilePath');

    modal.classList.add('active');
    listContainer.innerHTML = '<div class="loading-state">Scanning directory...</div>';
    importBtn.disabled = true;
    selectedExternalPath = null;
    selectedText.textContent = 'No file selected';

    try {
        const response = await fetch(`${API_BASE}/api/files/list`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path })
        });
        const data = await response.json();

        if (data.success) {
            currentBrowserPath = data.currentPath;
            renderBreadcrumbs(data.currentPath, data.platform);
            renderFileList(data.items);
        } else {
            throw new Error(data.error);
        }
    } catch (error) {
        console.error('File browser error:', error);
        listContainer.innerHTML = `<div class="loading-state" style="color: var(--danger-color);">Error: ${escapeHtml(error.message)}</div>`;
    }
}

function renderBreadcrumbs(path, platform) {
    const breadcrumbs = document.getElementById('fileBrowserBreadcrumbs');
    breadcrumbs.innerHTML = '';

    const isWindows = platform === 'nt';
    const separator = isWindows ? /[/\\]/ : /\//;
    const parts = path.split(separator).filter(p => p !== '');

    const rootItem = document.createElement('span');
    rootItem.className = 'breadcrumb-item';
    rootItem.textContent = isWindows ? 'Drive Root' : 'Root (/)';
    const defaultRoot = isWindows ? (parts[0] && parts[0].endsWith(':') ? `${parts[0]}\\` : 'C:\\') : '/';
    rootItem.addEventListener('click', () => openFileBrowser(defaultRoot));
    breadcrumbs.appendChild(rootItem);

    parts.forEach((part, index) => {
        const sep = document.createElement('span');
        sep.className = 'breadcrumb-separator';
        sep.textContent = ' / ';
        breadcrumbs.appendChild(sep);

        const item = document.createElement('span');
        item.className = 'breadcrumb-item';
        item.textContent = part;

        let targetPath;
        if (isWindows) {
            targetPath = parts.slice(0, index + 1).join('\\');
            if (/^[A-Za-z]:$/.test(targetPath)) {
                targetPath += '\\';
            }
        } else {
            targetPath = '/' + parts.slice(0, index + 1).join('/');
        }

        item.addEventListener('click', () => openFileBrowser(targetPath));
        breadcrumbs.appendChild(item);
    });
}

function renderFileList(items) {
    const listContainer = document.getElementById('fileBrowserList');
    listContainer.innerHTML = '';

    const fragment = document.createDocumentFragment();
    items.forEach(item => {
        const div = document.createElement('div');
        div.className = `file-item ${item.type}`;

        const isFolder = item.type === 'directory';
        const icon = isFolder
            ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>'
            : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>';

        const sizeText = item.size !== null && item.size !== undefined ? `${(item.size / 1024).toFixed(1)} KB` : '';

        div.innerHTML = `
            <div class="file-icon ${isFolder ? 'folder' : 'file'}">${icon}</div>
            <div class="file-name">${escapeHtml(item.name)}</div>
            <div class="file-size">${escapeHtml(sizeText)}</div>
        `;

        div.addEventListener('click', () => {
            if (isFolder) {
                openFileBrowser(item.path);
            } else if (item.name.toLowerCase().endsWith('.yml') || item.name.toLowerCase().endsWith('.yaml')) {
                listContainer.querySelectorAll('.file-item.selected').forEach(el => el.classList.remove('selected'));
                div.classList.add('selected');
                selectedExternalPath = item.path;
                document.getElementById('selectedFilePath').textContent = item.name;
                document.getElementById('fileBrowserModalImport').disabled = false;
            }
        });

        fragment.appendChild(div);
    });
    listContainer.appendChild(fragment);
}

async function importExternalYaml() {
    if (!selectedExternalPath) return;

    try {
        const response = await fetch(`${API_BASE}/api/files/read`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: selectedExternalPath })
        });
        const data = await response.json();

        if (data.success) {
            state.config = YAMLParser.parse(data.content);
            state.currentFilePath = selectedExternalPath;
            state.currentScreenIndex = state.config.essentials.screens.length > 0 ? 0 : null;

            document.getElementById('disableAutorotation').checked = state.config.essentials.disable_autorotation;
            renderScreensList();
            renderScreenEditor();
            renderCamerasList();
            checkExistingScreenshots();
            markAsChanged();

            showToast('Import Successful', `Loaded ${data.filename}. Click Save Config to apply.`, 'success');
            closeFileBrowser();
        } else {
            throw new Error(data.error);
        }
    } catch (error) {
        console.error('Import error:', error);
        showToast('Import Error', error.message, 'error');
    }
}

function closeFileBrowser() {
    document.getElementById('fileBrowserModal').classList.remove('active');
}

function importConfig() {
    openFileBrowser('/etc/opensurv');
}
window.importConfig = importConfig;

// ===== File Operations =====
async function loadConfig() {
    try {
        const response = await fetch(`${API_BASE}/api/config`);
        const data = await response.json();

        if (data.success) {
            state.config = YAMLParser.parse(data.content);
            if (data.path) {
                state.currentFilePath = data.path;
            }

            document.getElementById('disableAutorotation').checked = state.config.essentials.disable_autorotation;

            if (state.config.essentials.screens.length > 0) {
                selectScreen(0);
            } else {
                state.currentScreenIndex = null;
                renderScreensList();
                renderScreenEditor();
                renderCamerasList();
            }

            clearChangedFlag();
            showToast('Config Loaded', 'Configuration loaded successfully', 'success');
        } else {
            throw new Error(data.error || 'Failed to load configuration');
        }
    } catch (error) {
        console.error('Error loading config:', error);
        showToast('Load Error', error.message || 'Failed to load configuration file', 'error');
    }
}

async function saveConfig() {
    try {
        state.config.essentials.disable_autorotation = document.getElementById('disableAutorotation').checked;
        updateScreenSettings(false);

        const yamlText = YAMLParser.stringify(state.config);

        const response = await fetch(`${API_BASE}/api/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: yamlText })
        });

        const data = await response.json();

        if (data.success) {
            clearChangedFlag();
            showToast('Config Saved', 'Configuration saved successfully (backup created)', 'success');
            return true;
        }
        throw new Error(data.error || 'Failed to save configuration');
    } catch (error) {
        console.error('Error saving config:', error);
        showToast('Save Error', error.message || 'Failed to save configuration', 'error');
        return false;
    }
}
window.saveConfig = saveConfig;

function exportConfig() {
    try {
        state.config.essentials.disable_autorotation = document.getElementById('disableAutorotation').checked;
        updateScreenSettings(false);

        const yamlText = YAMLParser.stringify(state.config);

        const blob = new Blob([yamlText], { type: 'text/yaml' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'monitor1.yml';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);

        showToast('Config Exported', 'Configuration exported to file', 'success');
    } catch (error) {
        console.error('Error exporting config:', error);
        showToast('Export Error', 'Failed to export configuration', 'error');
    }
}

async function restartOpenSurv() {
    if (!confirm('Are you sure you want to restart OpenSurv? This will save your configuration and restart the display.')) {
        return;
    }

    try {
        const saved = await saveConfig();
        if (!saved) return;

        const response = await fetch(`${API_BASE}/api/restart`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        });

        const data = await response.json();

        if (data.success) {
            showToast('OpenSurv Restarted', 'OpenSurv is restarting...', 'success');
        } else {
            throw new Error(data.error || 'Failed to restart OpenSurv');
        }
    } catch (error) {
        console.error('Error restarting OpenSurv:', error);
        showToast('Restart Error', error.message || 'Failed to restart OpenSurv. You may need to run: sudo systemctl restart lightdm.service', 'warning');
    }
}

async function checkExistingScreenshots() {
    if (state.currentScreenIndex === null) return;
    const screen = state.config.essentials.screens[state.currentScreenIndex];
    if (!screen || screen.streams.length === 0) return;

    try {
        const payload = {
            streams: screen.streams.map(s => ({ url: s.url }))
        };

        const response = await fetch(`${API_BASE}/api/screenshots/check`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        const data = await response.json();

        if (data.success && Object.keys(data.screenshots).length > 0) {
            state.screenshots = { ...state.screenshots, ...data.screenshots };
            renderCamerasList();
        }
    } catch (error) {
        console.error('Error checking existing screenshots:', error);
    }
}

async function retrieveScreenshots() {
    if (state.currentScreenIndex === null) return;

    const screen = state.config.essentials.screens[state.currentScreenIndex];
    if (!screen || screen.streams.length === 0) {
        showToast('No Cameras', 'Add cameras before retrieving screenshots', 'warning');
        return;
    }

    // Deduplicate stream URLs so identical URLs aren't captured multiple times
    const uniqueTargets = [];
    const seenUrls = new Set();
    screen.streams.forEach((stream, idx) => {
        if (stream.url && !seenUrls.has(stream.url)) {
            seenUrls.add(stream.url);
            uniqueTargets.push({ url: stream.url, name: stream.name || `Camera ${idx + 1}` });
        }
    });

    if (uniqueTargets.length === 0) {
        showToast('No Streams', 'No valid stream URLs to capture', 'warning');
        return;
    }

    const btn = document.getElementById('retrieveScreenshotsBtn');
    const originalHtml = btn.innerHTML;

    btn.disabled = true;
    showToast('Capture Started', `Capturing thumbnails for ${uniqueTargets.length} camera stream${uniqueTargets.length !== 1 ? 's' : ''}...`, 'info');

    let completed = 0;
    let successCount = 0;
    let failCount = 0;
    const total = uniqueTargets.length;

    const updateButtonStatus = () => {
        btn.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="spin"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> Capturing ${completed}/${total}...`;
    };

    updateButtonStatus();

    try {
        // Bounded concurrency (up to 4 cameras at once) for fast parallel capture with live UI progress
        const concurrency = Math.min(4, total);
        let nextIndex = 0;

        const worker = async () => {
            while (nextIndex < total) {
                const target = uniqueTargets[nextIndex++];
                try {
                    const response = await fetch(`${API_BASE}/api/screenshots/capture`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ streams: [{ url: target.url }] })
                    });

                    const data = await response.json();

                    if (data.success && data.screenshots && data.screenshots[target.url]) {
                        state.screenshots[target.url] = data.screenshots[target.url];
                        successCount++;
                        renderCamerasList();
                    } else {
                        failCount++;
                    }
                } catch (err) {
                    console.error(`Failed to capture ${target.name}:`, err);
                    failCount++;
                } finally {
                    completed++;
                    updateButtonStatus();
                }
            }
        };

        await Promise.all(Array.from({ length: concurrency }, () => worker()));

        showToast(
            'Capture Complete',
            `Successfully captured ${successCount} of ${total} stream${total !== 1 ? 's' : ''}.${failCount > 0 ? ` ${failCount} failed.` : ''}`,
            successCount > 0 ? 'success' : 'warning'
        );
    } catch (error) {
        console.error('Screenshot error:', error);
        showToast('System Error', error.message || 'Fatal error during capture', 'error');
    } finally {
        btn.disabled = false;
        btn.innerHTML = originalHtml;
    }
}

async function rebootSystem() {
    if (!confirm('WARNING: This will REBOOT the entire server. Are you sure?')) {
        return;
    }

    try {
        const response = await fetch(`${API_BASE}/api/reboot`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        });
        const data = await response.json();

        if (data.success) {
            showToast('System Rebooting', 'Server is restarting now...', 'success');
        } else {
            throw new Error(data.error);
        }
    } catch (error) {
        console.error('Reboot error:', error);
        showToast('Reboot Failed', error.message, 'error');
    }
}

// ===== Update Management =====
let updateDownloadUrl = null;

async function checkForUpdates() {
    const statusText = document.getElementById('updateStatusText');
    const statusSubtext = document.getElementById('updateStatusSubtext');
    const checkBtn = document.getElementById('checkForUpdatesBtn');
    const updateBtn = document.getElementById('performUpdateBtn');
    const reinstallBtn = document.getElementById('reinstallUpdateBtn');
    const releaseNotes = document.getElementById('updateReleaseNotes');

    if (!statusText) return;

    statusText.textContent = 'Checking for updates...';
    statusText.style.color = 'var(--text-primary)';
    checkBtn.disabled = true;
    updateBtn.style.display = 'none';
    if (reinstallBtn) reinstallBtn.style.display = 'none';
    releaseNotes.style.display = 'none';

    try {
        const response = await fetch(`${API_BASE}/api/update/check`);
        const data = await response.json();

        const versionEl = document.getElementById('currentVersionDisplay');
        const currentVersion = data.current_version || (versionEl ? versionEl.textContent : '2.2');
        if (versionEl) {
            versionEl.textContent = currentVersion;
        }

        if (data.update_available) {
            statusText.textContent = `Update Available: v${data.latest_version}`;
            statusText.style.color = 'var(--success-color)';
            statusSubtext.textContent = `Current version: v${currentVersion} • A new update is available.`;
            statusSubtext.style.color = 'var(--text-muted)';

            updateDownloadUrl = data.download_url;
            updateBtn.style.display = 'block';

            if (data.release_notes) {
                releaseNotes.textContent = data.release_notes;
                releaseNotes.style.display = 'block';
            }
        } else if (data.error) {
            statusText.textContent = 'Check failed';
            statusSubtext.textContent = data.error;
            statusSubtext.style.color = 'var(--danger-color)';
        } else {
            statusText.textContent = 'You are on the latest version';
            statusText.style.color = 'var(--text-secondary)';
            statusSubtext.textContent = `Current version: v${currentVersion}`;
            statusSubtext.style.color = 'var(--text-muted)';
            if (data.download_url) {
                updateDownloadUrl = data.download_url;
                if (reinstallBtn) reinstallBtn.style.display = 'block';
            }
        }
    } catch (error) {
        console.error('Update check error:', error);
        statusText.textContent = 'Check failed';
        statusSubtext.textContent = 'Could not connect to update server';
        statusSubtext.style.color = 'var(--danger-color)';
    } finally {
        checkBtn.disabled = false;
    }
}

async function performUpdate() {
    if (!updateDownloadUrl) return;

    const statusText = document.getElementById('updateStatusText');
    const updateBtn = document.getElementById('performUpdateBtn');
    const reinstallBtn = document.getElementById('reinstallUpdateBtn');
    const checkBtn = document.getElementById('checkForUpdatesBtn');

    if (!confirm('This will download and install the release from GitHub. The application will restart. Continue?')) {
        return;
    }

    statusText.textContent = 'Updating... Please wait.';
    updateBtn.disabled = true;
    if (reinstallBtn) reinstallBtn.disabled = true;
    if (checkBtn) checkBtn.disabled = true;
    updateBtn.textContent = 'Updating...';

    try {
        const response = await fetch(`${API_BASE}/api/update/perform`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ download_url: updateDownloadUrl })
        });

        const data = await response.json();

        if (data.success) {
            statusText.textContent = 'Updating...';
            showToast('Update Started', 'The server is updating and will restart shortly. Reloading page...', 'success');

            document.body.style.opacity = '0.5';
            document.body.style.pointerEvents = 'none';

            setTimeout(() => {
                location.reload();
            }, 15000);
        } else {
            throw new Error(data.error);
        }
    } catch (error) {
        console.error('Update error:', error);
        statusText.textContent = 'Update failed';
        showToast('Update Failed', error.message, 'error');
        updateBtn.disabled = false;
        if (reinstallBtn) reinstallBtn.disabled = false;
        if (checkBtn) checkBtn.disabled = false;
        updateBtn.textContent = 'Update Now';
    }
}

window.checkForUpdates = checkForUpdates;
window.performUpdate = performUpdate;

// ===== Raw Editor =====
const rawEditorModal = document.getElementById('rawEditorModal');
const rawEditorBtn = document.getElementById('rawEditorBtn');
const rawEditorClose = document.getElementById('rawEditorModalClose');
const rawEditorCancel = document.getElementById('rawEditorCancel');
const rawEditorSave = document.getElementById('rawEditorSave');
const rawEditorContent = document.getElementById('rawEditorContent');

async function openRawEditor() {
    rawEditorModal.classList.add('active');
    rawEditorContent.value = 'Loading configuration...';
    rawEditorContent.disabled = true;

    try {
        const response = await fetch(`${API_BASE}/api/config`);
        const data = await response.json();

        if (data.success) {
            rawEditorContent.value = data.content;
            rawEditorContent.disabled = false;
        } else {
            rawEditorContent.value = `Error loading config: ${data.error}`;
        }
    } catch (error) {
        console.error('Error fetching raw config:', error);
        rawEditorContent.value = `Failed to connect to server: ${error.message}`;
    }
}

function closeRawEditor() {
    rawEditorModal.classList.remove('active');
}

async function saveRawFile() {
    const content = rawEditorContent.value;
    if (!content.trim()) {
        showToast('Validation Error', 'Configuration cannot be empty', 'error');
        return;
    }

    const saveBtn = document.getElementById('rawEditorSave');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Validating...';

    try {
        // Validate YAML syntax before prompting to overwrite
        const validateResp = await fetch(`${API_BASE}/api/validate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content })
        });
        const validateData = await validateResp.json();
        if (!validateData.success) {
            showToast('Invalid YAML Syntax', validateData.error || 'Please fix YAML syntax errors before saving.', 'error');
            return;
        }

        if (!confirm('Save raw configuration and overwrite the existing file? A backup will be created automatically.')) {
            return;
        }

        saveBtn.textContent = 'Saving...';
        const response = await fetch(`${API_BASE}/api/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content })
        });

        const data = await response.json();

        if (data.success) {
            clearChangedFlag();
            showToast('Success', 'Configuration saved successfully', 'success');
            closeRawEditor();
            loadConfig();
        } else {
            showToast('Error', data.error || 'Failed to save configuration', 'error');
        }
    } catch (error) {
        console.error('Error saving raw config:', error);
        showToast('Error', 'Failed to connect to server', 'error');
    } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Changes';
    }
}

// ===== Alternate URLs Management =====
function renderAlternateUrlsList() {
    const container = document.getElementById('alternateUrlsList');
    container.innerHTML = '';

    if (currentAlternateUrls.length === 0) {
        container.innerHTML = '<div style="padding: 12px; text-align: center; color: var(--text-muted); font-size: 0.85rem;">No alternate URLs saved</div>';
        return;
    }

    const fragment = document.createDocumentFragment();
    currentAlternateUrls.forEach((url, index) => {
        const urlItem = document.createElement('div');
        urlItem.className = 'alt-url-item';

        const input = document.createElement('input');
        input.type = 'text';
        input.readOnly = true;
        input.value = url;
        input.className = 'alt-url-input';

        const activateBtn = document.createElement('button');
        activateBtn.type = 'button';
        activateBtn.className = 'btn btn-xs btn-secondary activate-url-btn';
        activateBtn.textContent = 'Activate';
        activateBtn.addEventListener('click', () => activateAlternateUrl(index));

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'btn btn-xs btn-ghost-danger remove-url-btn';
        removeBtn.title = 'Remove Alternate URL';
        removeBtn.innerHTML = `
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
        `;
        removeBtn.addEventListener('click', () => removeAlternateUrl(index));

        urlItem.appendChild(input);
        urlItem.appendChild(activateBtn);
        urlItem.appendChild(removeBtn);
        fragment.appendChild(urlItem);
    });

    container.appendChild(fragment);
}

function addAlternateUrl() {
    const activeUrlInput = document.getElementById('cameraUrl');
    const currentActive = activeUrlInput.value.trim();

    if (!currentActive) {
        showToast('No URL', 'Please enter a stream URL first', 'warning');
        return;
    }

    if (currentAlternateUrls.includes(currentActive)) {
        showToast('Duplicate URL', 'This URL is already in the alternate list', 'warning');
        return;
    }

    currentAlternateUrls.push(currentActive);
    document.getElementById('alternateUrlSection').style.display = 'block';
    renderAlternateUrlsList();

    showToast('Added to Alternates', 'Current URL added to alternate URLs', 'success');
}

function activateAlternateUrl(index) {
    const activeUrlInput = document.getElementById('cameraUrl');
    const currentActive = activeUrlInput.value.trim();
    const selectedUrl = currentAlternateUrls[index];

    if (!selectedUrl) return;

    // Avoid inserting empty strings or creating duplicates in alternates
    const alreadyExistsElsewhere = currentAlternateUrls.some((u, i) => i !== index && u === currentActive);
    if (!currentActive || currentActive === selectedUrl || alreadyExistsElsewhere) {
        currentAlternateUrls.splice(index, 1);
    } else {
        currentAlternateUrls[index] = currentActive;
    }

    activeUrlInput.value = selectedUrl;

    if (currentAlternateUrls.length === 0) {
        document.getElementById('alternateUrlSection').style.display = 'none';
    }
    renderAlternateUrlsList();

    showToast('URL Activated', 'Alternate URL is now active', 'success');
}

function removeAlternateUrl(index) {
    currentAlternateUrls.splice(index, 1);

    if (currentAlternateUrls.length === 0) {
        document.getElementById('alternateUrlSection').style.display = 'none';
    }

    renderAlternateUrlsList();
    showToast('URL Removed', 'Alternate URL removed', 'success');
}

// ===== Theme Management =====
function getCurrentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

function applyTheme(theme, persist = true) {
    const normalized = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', normalized);

    if (persist) {
        try {
            localStorage.setItem('opensurv_theme', normalized);
        } catch (e) {
            // Ignore storage errors in restricted environments
        }
    }

    const btn = document.getElementById('themeToggleBtn');
    const sunIcon = document.getElementById('themeIconSun');
    const moonIcon = document.getElementById('themeIconMoon');
    const isLight = normalized === 'light';

    if (sunIcon) sunIcon.style.display = isLight ? 'none' : '';
    if (moonIcon) moonIcon.style.display = isLight ? '' : 'none';
    if (btn) {
        const label = isLight ? 'Switch to Dark Theme' : 'Switch to Light Theme';
        btn.title = label;
        btn.setAttribute('aria-label', label);
    }
}

function toggleTheme() {
    applyTheme(getCurrentTheme() === 'light' ? 'dark' : 'light', true);
}

// ===== OpenSurv Pro Detection & Link =====
async function checkOpenSurvPro() {
    const banner = document.getElementById('opensurvProBanner');
    const promoLink = document.getElementById('opensurvProPromoLink');
    const adminLink = document.getElementById('opensurvProAdminLink');
    const adminDot = document.getElementById('opensurvProDot');

    try {
        const response = await fetch(`${API_BASE}/api/opensurv-pro`);
        const data = await response.json();
        if (!data.success) return;

        if (data.installed) {
            if (banner) banner.style.display = 'none';
            if (adminLink) {
                const port = data.port || 5000;
                const host = window.location.hostname || 'localhost';
                const adminUrl = `${window.location.protocol}//${host}:${port}`;
                adminLink.href = adminUrl;
                adminLink.title = data.version
                    ? `Open Tonys OpenSurv Pro v${data.version} Web Admin (${adminUrl})`
                    : `Open Tonys OpenSurv Pro Web Admin (${adminUrl})`;
                if (adminDot) {
                    adminDot.classList.toggle('off', !data.running);
                }
                adminLink.style.display = 'inline-flex';
            }
        } else {
            if (adminLink) adminLink.style.display = 'none';
            if (promoLink && data.repo_url) {
                promoLink.href = data.repo_url;
            }

            let dismissed = false;
            try {
                dismissed = sessionStorage.getItem('opensurv_pro_banner_dismissed') === '1';
            } catch (e) {
                // Ignore storage errors
            }
            if (banner && !dismissed) {
                banner.style.display = 'block';
            }
        }
    } catch (error) {
        console.debug('OpenSurv Pro check skipped:', error);
    }
}

// ===== Event Listeners =====
document.addEventListener('DOMContentLoaded', () => {
    // Sync theme toggle icon with active theme
    applyTheme(getCurrentTheme(), false);

    const themeToggleBtn = document.getElementById('themeToggleBtn');
    if (themeToggleBtn) {
        themeToggleBtn.addEventListener('click', toggleTheme);
    }

    const dismissProBannerBtn = document.getElementById('dismissProBannerBtn');
    if (dismissProBannerBtn) {
        dismissProBannerBtn.addEventListener('click', () => {
            const banner = document.getElementById('opensurvProBanner');
            if (banner) banner.style.display = 'none';
            try {
                sessionStorage.setItem('opensurv_pro_banner_dismissed', '1');
            } catch (e) {
                // Ignore storage errors
            }
        });
    }

    window.addEventListener('storage', (e) => {
        if (e.key === 'opensurv_theme' && (e.newValue === 'light' || e.newValue === 'dark')) {
            applyTheme(e.newValue, false);
        }
    });

    loadConfig();
    checkOpenSurvPro();

    // Header buttons
    document.getElementById('importBtn').addEventListener('click', importConfig);
    document.getElementById('exportBtn').addEventListener('click', exportConfig);
    document.getElementById('saveBtn').addEventListener('click', saveConfig);
    document.getElementById('headerUpdatesBtn').addEventListener('click', () => {
        openSettingsModal();
        const modalBody = document.querySelector('#settingsModal .modal-body');
        if (modalBody) setTimeout(() => { modalBody.scrollTop = modalBody.scrollHeight; }, 100);
    });
    document.getElementById('backupsBtn').addEventListener('click', openBackupsModal);
    document.getElementById('settingsBtn').addEventListener('click', openSettingsModal);
    document.getElementById('restartBtn').addEventListener('click', restartOpenSurv);

    const rebootBtn = document.getElementById('rebootBtn');
    if (rebootBtn) rebootBtn.addEventListener('click', rebootSystem);

    // Header "More" Dropdown Menu
    const moreMenuBtn = document.getElementById('moreMenuBtn');
    const moreMenu = document.getElementById('moreMenu');
    if (moreMenuBtn && moreMenu) {
        const closeMenu = () => {
            moreMenu.classList.remove('open');
            moreMenuBtn.setAttribute('aria-expanded', 'false');
        };
        moreMenuBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOpen = moreMenu.classList.toggle('open');
            moreMenuBtn.setAttribute('aria-expanded', String(isOpen));
        });
        moreMenu.addEventListener('click', closeMenu);
        document.addEventListener('click', closeMenu);
    }

    // Camera Filter Pills
    const filterPills = document.getElementById('cameraFilterPills');
    if (filterPills) {
        filterPills.querySelectorAll('.filter-pill').forEach(pill => {
            pill.addEventListener('click', () => {
                state.cameraFilter = pill.dataset.filter || 'all';
                filterPills.querySelectorAll('.filter-pill').forEach(p => p.classList.toggle('active', p === pill));
                renderCamerasList();
            });
        });
    }

    // Settings Modal
    document.getElementById('settingsModalClose').addEventListener('click', closeSettingsModal);
    document.getElementById('settingsModalCloseBtn').addEventListener('click', closeSettingsModal);
    document.getElementById('saveSettingsBtn').addEventListener('click', saveSettings);
    document.getElementById('settingsModal').addEventListener('click', (e) => {
        if (e.target.id === 'settingsModal') closeSettingsModal();
    });

    // Backups Modal
    document.getElementById('backupsModalClose').addEventListener('click', closeBackupsModal);
    document.getElementById('backupsModalOk').addEventListener('click', closeBackupsModal);
    document.getElementById('backupsModal').addEventListener('click', (e) => {
        if (e.target.id === 'backupsModal') closeBackupsModal();
    });

    // File Browser Modal
    document.getElementById('fileBrowserModalClose').addEventListener('click', closeFileBrowser);
    document.getElementById('fileBrowserModalCancel').addEventListener('click', closeFileBrowser);
    document.getElementById('fileBrowserModalImport').addEventListener('click', importExternalYaml);
    document.getElementById('fileBrowserModal').addEventListener('click', (e) => {
        if (e.target.id === 'fileBrowserModal') closeFileBrowser();
    });

    // Raw Editor Modal
    if (rawEditorBtn) rawEditorBtn.addEventListener('click', openRawEditor);
    if (rawEditorClose) rawEditorClose.addEventListener('click', closeRawEditor);
    if (rawEditorCancel) rawEditorCancel.addEventListener('click', closeRawEditor);
    if (rawEditorSave) rawEditorSave.addEventListener('click', saveRawFile);
    if (rawEditorModal) {
        rawEditorModal.addEventListener('click', (e) => {
            if (e.target.id === 'rawEditorModal') closeRawEditor();
        });
    }
    // Insert 2 spaces instead of tab in YAML Raw Editor
    if (rawEditorContent) {
        rawEditorContent.addEventListener('keydown', (e) => {
            if (e.key === 'Tab') {
                e.preventDefault();
                const start = rawEditorContent.selectionStart;
                const end = rawEditorContent.selectionEnd;
                rawEditorContent.value = rawEditorContent.value.substring(0, start) + '  ' + rawEditorContent.value.substring(end);
                rawEditorContent.selectionStart = rawEditorContent.selectionEnd = start + 2;
            }
        });
    }

    // Screen buttons (including Welcome Screen CTA)
    document.getElementById('addScreenBtn').addEventListener('click', addScreen);
    const welcomeAddScreenBtn = document.getElementById('welcomeAddScreenBtn');
    if (welcomeAddScreenBtn) {
        welcomeAddScreenBtn.addEventListener('click', addScreen);
    }

    // Screen editor
    document.getElementById('deleteScreenBtn').addEventListener('click', deleteScreen);
    document.getElementById('addCameraBtn').addEventListener('click', () => openCameraModal('add'));
    document.getElementById('retrieveScreenshotsBtn').addEventListener('click', retrieveScreenshots);
    document.getElementById('previewScreenBtn').addEventListener('click', () => {
        if (typeof showScreenPreviewDraggable === 'function') {
            showScreenPreviewDraggable();
        }
    });

    document.getElementById('togglePreviewImages').addEventListener('change', () => {
        if (typeof window.updatePreviewImagesVisibility === 'function') {
            window.updatePreviewImagesVisibility();
        } else if (typeof showScreenPreviewDraggable === 'function') {
            showScreenPreviewDraggable();
        }
    });

    // Screen & global settings change tracking
    document.getElementById('screenDuration').addEventListener('change', () => updateScreenSettings(true));
    document.getElementById('screenColumns').addEventListener('change', () => updateScreenSettings(true));
    document.getElementById('screenRotate90').addEventListener('change', () => updateScreenSettings(true));
    document.getElementById('screenDisableProbing').addEventListener('change', () => updateScreenSettings(true));
    document.getElementById('disableAutorotation').addEventListener('change', (e) => {
        state.config.essentials.disable_autorotation = e.target.checked;
        markAsChanged();
    });

    // Camera modal
    document.getElementById('modalClose').addEventListener('click', closeCameraModal);
    document.getElementById('modalCancel').addEventListener('click', closeCameraModal);
    document.getElementById('modalSave').addEventListener('click', saveCamera);
    document.getElementById('cameraForceCoords').addEventListener('change', (e) => {
        document.getElementById('coordsSection').style.display = e.target.checked ? 'block' : 'none';
    });
    document.getElementById('cameraModal').addEventListener('click', (e) => {
        if (e.target.id === 'cameraModal') closeCameraModal();
    });

    // Alternate URL buttons
    const addAlternateBtn = document.getElementById('addAlternateUrlBtn');
    if (addAlternateBtn) addAlternateBtn.addEventListener('click', addAlternateUrl);
    const saveAsAlternateBtn = document.getElementById('saveAsAlternateBtn');
    if (saveAsAlternateBtn) saveAsAlternateBtn.addEventListener('click', addAlternateUrl);

    // Preview modal
    const handleClosePreview = () => {
        if (typeof closePreviewModalDraggable === 'function') {
            closePreviewModalDraggable();
        }
    };
    document.getElementById('previewModalClose').addEventListener('click', handleClosePreview);
    document.getElementById('previewModalOk').addEventListener('click', handleClosePreview);
    document.getElementById('previewModal').addEventListener('click', (e) => {
        if (e.target.id === 'previewModal') handleClosePreview();
    });

    // Escape key closes topmost open modal
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const modals = [
            { id: 'cameraModal', close: closeCameraModal },
            { id: 'rawEditorModal', close: closeRawEditor },
            { id: 'fileBrowserModal', close: closeFileBrowser },
            { id: 'backupsModal', close: closeBackupsModal },
            { id: 'settingsModal', close: closeSettingsModal },
            { id: 'previewModal', close: handleClosePreview }
        ];
        for (const m of modals) {
            const el = document.getElementById(m.id);
            if (el && el.classList.contains('active')) {
                m.close();
                break;
            }
        }
    });

    // Warn before leaving page with unsaved changes
    window.addEventListener('beforeunload', (e) => {
        if (state.hasUnsavedChanges) {
            e.preventDefault();
            e.returnValue = '';
        }
    });
});
