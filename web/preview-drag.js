// ===== Screen Preview with Drag & Drop, Selection List, Snapping, and Grid =====
let previewState = {
    dragging: null,
    resizing: null,
    startX: 0,
    startY: 0,
    startLeft: 0,
    startTop: 0,
    startWidth: 0,
    startHeight: 0,
    dragStartCoords: null,
    canvasRect: null,
    otherCameraRects: [],
    screenWidth: 1920,
    screenHeight: 1080,
    hasChanges: false,
    selectedCamera: null,
    draftStreams: null // Map<streamIndex, { coords: [x1,y1,x2,y2], showontop: boolean, modifiedShowOnTop: boolean }>
};

function _escape(val) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(val);
    return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function _buildInitialDrafts(screen) {
    const drafts = new Map();
    const activeWithoutCoords = screen.streams
        .map((stream, index) => ({ stream, index }))
        .filter(({ stream }) => !stream.disabled && (!stream.force_coordinates || stream.force_coordinates.length !== 4));

    const columns = screen.nr_of_columns || 2;
    const rows = activeWithoutCoords.length > 0 ? Math.ceil(activeWithoutCoords.length / columns) : 1;
    const cellWidth = previewState.screenWidth / columns;
    const cellHeight = previewState.screenHeight / rows;

    const autoCoordsMap = new Map();
    activeWithoutCoords.forEach(({ index }, autoIdx) => {
        const col = autoIdx % columns;
        const row = Math.floor(autoIdx / columns);
        autoCoordsMap.set(index, [
            Math.round(col * cellWidth),
            Math.round(row * cellHeight),
            Math.round((col + 1) * cellWidth),
            Math.round((row + 1) * cellHeight)
        ]);
    });

    screen.streams.forEach((stream, index) => {
        if (stream.disabled) return;
        const coords = (stream.force_coordinates && stream.force_coordinates.length === 4)
            ? [...stream.force_coordinates]
            : autoCoordsMap.get(index);
        if (!coords) return;

        drafts.set(index, {
            coords,
            showontop: Boolean(stream.showontop),
            originalShowOnTop: stream.showontop,
            modifiedShowOnTop: false
        });
    });

    return drafts;
}

function _applyCameraVisuals(camDiv, index, coords) {
    const [x1, y1, x2, y2] = coords;
    const width = x2 - x1;
    const height = y2 - y1;

    camDiv.style.left = `${(x1 / previewState.screenWidth) * 100}%`;
    camDiv.style.top = `${(y1 / previewState.screenHeight) * 100}%`;
    camDiv.style.width = `${(width / previewState.screenWidth) * 100}%`;
    camDiv.style.height = `${(height / previewState.screenHeight) * 100}%`;
    camDiv.dataset.coords = JSON.stringify(coords);

    const coordsElements = camDiv.querySelectorAll('.preview-camera-coords');
    if (coordsElements.length >= 2) {
        coordsElements[0].textContent = `${width}x${height}px`;
        coordsElements[1].textContent = `[${x1}, ${y1}, ${x2}, ${y2}]`;
    }

    const listItem = document.querySelector(`.preview-camera-item[data-index="${index}"]`);
    if (listItem) {
        const info = listItem.querySelector('.preview-camera-item-info');
        if (info) info.textContent = `${width}x${height}px • [${x1}, ${y1}, ${x2}, ${y2}]`;
    }

    if (previewState.selectedCamera === index) {
        const manualX = document.getElementById('manualX');
        const manualY = document.getElementById('manualY');
        const manualW = document.getElementById('manualWidth');
        const manualH = document.getElementById('manualHeight');
        if (manualX) manualX.value = x1;
        if (manualY) manualY.value = y1;
        if (manualW) manualW.value = width;
        if (manualH) manualH.value = height;
    }

    if (previewState.draftStreams && previewState.draftStreams.has(index)) {
        previewState.draftStreams.get(index).coords = coords;
    }
}

function _applyCameraBackground(camDiv, stream, showImages) {
    const screenshot = state.screenshots && state.screenshots[stream.url];
    const iconEl = camDiv.querySelector('.preview-camera-icon');
    const nameEl = camDiv.querySelector('.preview-camera-name');

    if (showImages && screenshot) {
        camDiv.style.backgroundImage = `url("/screenshots/${encodeURI(screenshot)}")`;
        camDiv.style.backgroundSize = 'cover';
        camDiv.style.backgroundPosition = 'center';
        camDiv.classList.add('has-image');
        if (iconEl) iconEl.style.display = 'none';
        if (nameEl) {
            nameEl.style.textShadow = '0 1px 3px rgba(0,0,0,0.8)';
            nameEl.style.fontWeight = '700';
        }
    } else {
        camDiv.style.backgroundImage = '';
        camDiv.classList.remove('has-image');
        if (iconEl) iconEl.style.display = '';
        if (nameEl) {
            nameEl.style.textShadow = '';
            nameEl.style.fontWeight = '';
        }
    }
}

window.updatePreviewImagesVisibility = function () {
    const modal = document.getElementById('previewModal');
    if (!modal || !modal.classList.contains('active') || state.currentScreenIndex === null) return;

    const screen = state.config.essentials.screens[state.currentScreenIndex];
    const toggle = document.getElementById('togglePreviewImages');
    const showImages = Boolean(toggle && toggle.checked);

    document.querySelectorAll('#previewCanvas .preview-camera').forEach(camDiv => {
        const index = parseInt(camDiv.dataset.index, 10);
        const stream = screen.streams[index];
        if (stream) {
            _applyCameraBackground(camDiv, stream, showImages);
        }
    });
};

window.showScreenPreviewDraggable = function () {
    if (state.currentScreenIndex === null) return;

    const screen = state.config.essentials.screens[state.currentScreenIndex];
    if (!screen) return;

    const modal = document.getElementById('previewModal');
    const canvas = document.getElementById('previewCanvas');
    const cameraList = document.getElementById('previewCameraList');

    // Initialize session state only when freshly opening the modal
    const isFreshOpen = !modal.classList.contains('active');
    if (isFreshOpen) {
        previewState.screenWidth = state.resolution.width;
        previewState.screenHeight = state.resolution.height;
        previewState.hasChanges = false;
        previewState.selectedCamera = null;
        previewState.draftStreams = _buildInitialDrafts(screen);
    } else if (!previewState.draftStreams) {
        previewState.draftStreams = _buildInitialDrafts(screen);
    }

    const grid = document.getElementById('previewGrid');
    const toggleGrid = document.getElementById('toggleGrid');

    if (toggleGrid && toggleGrid.checked) grid.classList.add('active');
    else grid.classList.remove('active');

    canvas.innerHTML = '';
    canvas.appendChild(grid);
    cameraList.innerHTML = '';

    // Initialize resolution UI
    const resPreset = document.getElementById('resPreset');
    const resWidth = document.getElementById('resWidth');
    const resHeight = document.getElementById('resHeight');
    const customInputs = document.getElementById('customResInputs');

    const resStr = `${previewState.screenWidth}x${previewState.screenHeight}`;
    let foundPreset = false;
    for (let i = 0; i < resPreset.options.length; i++) {
        if (resPreset.options[i].value === resStr) {
            resPreset.selectedIndex = i;
            foundPreset = true;
            break;
        }
    }

    if (!foundPreset) {
        resPreset.value = 'custom';
        customInputs.style.display = 'flex';
    } else {
        customInputs.style.display = 'none';
    }

    canvas.style.aspectRatio = `${previewState.screenWidth} / ${previewState.screenHeight}`;
    resWidth.value = previewState.screenWidth;
    resHeight.value = previewState.screenHeight;

    const showImages = Boolean(document.getElementById('togglePreviewImages') && document.getElementById('togglePreviewImages').checked);
    const listFragment = document.createDocumentFragment();
    const canvasFragment = document.createDocumentFragment();

    previewState.draftStreams.forEach((draft, index) => {
        const stream = screen.streams[index];
        if (!stream || stream.disabled) return;

        const [x1, y1, x2, y2] = draft.coords;
        const width = x2 - x1;
        const height = y2 - y1;
        const displayName = stream.name || `Camera ${index + 1}`;
        const safeDisplayName = _escape(displayName);

        // Sidebar list item
        const listItem = document.createElement('div');
        listItem.className = 'preview-camera-item';
        listItem.dataset.index = index;
        listItem.innerHTML = `
            <div class="preview-camera-item-name">${safeDisplayName}</div>
            <div class="preview-camera-item-info">${width}x${height}px • [${x1}, ${y1}, ${x2}, ${y2}]</div>
        `;
        listItem.addEventListener('click', () => selectPreviewCamera(index));
        listFragment.appendChild(listItem);

        // Canvas camera box
        const cameraDiv = document.createElement('div');
        cameraDiv.className = 'preview-camera' + (draft.showontop ? ' show-on-top' : '');
        cameraDiv.style.left = `${(x1 / previewState.screenWidth) * 100}%`;
        cameraDiv.style.top = `${(y1 / previewState.screenHeight) * 100}%`;
        cameraDiv.style.width = `${(width / previewState.screenWidth) * 100}%`;
        cameraDiv.style.height = `${(height / previewState.screenHeight) * 100}%`;
        cameraDiv.style.cursor = 'grab';
        cameraDiv.dataset.index = index;
        cameraDiv.dataset.coords = JSON.stringify([x1, y1, x2, y2]);

        cameraDiv.innerHTML = `
            <div class="preview-camera-icon">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                    <circle cx="12" cy="13" r="4"/>
                </svg>
            </div>
            <div class="preview-camera-name">${safeDisplayName}</div>
            <div class="preview-camera-coords">${width}x${height}px</div>
            <div class="preview-camera-coords">[${x1}, ${y1}, ${x2}, ${y2}]</div>
            <div class="preview-resize-handle"></div>
        `;

        _applyCameraBackground(cameraDiv, stream, showImages);
        cameraDiv.title = `${displayName}\nClick to select, then drag or use arrow keys to move. Drag corner to resize.`;

        cameraDiv.addEventListener('click', () => {
            if (!previewState.dragging && !previewState.resizing) {
                selectPreviewCamera(index);
            }
        });

        setupDragAndResize(cameraDiv, canvas);
        canvasFragment.appendChild(cameraDiv);
    });

    cameraList.appendChild(listFragment);
    canvas.appendChild(canvasFragment);

    modal.classList.add('active');
    fitPreviewCanvas();

    // Restore selection if re-rendering (e.g. after resolution change)
    if (previewState.selectedCamera !== null && previewState.draftStreams.has(previewState.selectedCamera)) {
        selectPreviewCamera(previewState.selectedCamera);
    } else {
        const manualSection = document.getElementById('manualEntrySection');
        if (manualSection) manualSection.style.display = 'none';
    }

    updatePreviewInfo();
    updatePreviewSaveButton();
    initPreviewControls();
};

function fitPreviewCanvas() {
    const stage = document.querySelector('.preview-stage');
    const canvas = document.getElementById('previewCanvas');
    if (!stage || !canvas) return;

    const availW = Math.max(200, stage.clientWidth - 40);
    const availH = Math.max(150, stage.clientHeight - 40);
    const ratio = previewState.screenWidth / previewState.screenHeight;

    let targetW = availW;
    let targetH = targetW / ratio;
    if (targetH > availH) {
        targetH = availH;
        targetW = targetH * ratio;
    }

    canvas.style.width = `${Math.floor(targetW)}px`;
    canvas.style.height = `${Math.floor(targetH)}px`;
}

window.addEventListener('resize', () => {
    const modal = document.getElementById('previewModal');
    if (modal && modal.classList.contains('active')) {
        fitPreviewCanvas();
    }
});

function selectPreviewCamera(index) {
    previewState.selectedCamera = index;

    document.querySelectorAll('.preview-camera-item').forEach((item) => {
        item.classList.toggle('selected', parseInt(item.dataset.index, 10) === index);
    });

    document.querySelectorAll('.preview-camera').forEach((cam) => {
        const isSelected = parseInt(cam.dataset.index, 10) === index;
        if (isSelected) {
            cam.style.zIndex = '100';
            cam.style.boxShadow = '0 0 0 2px #ffffff, 0 0 0 4px var(--primary-color)';

            const manualSection = document.getElementById('manualEntrySection');
            const coords = JSON.parse(cam.dataset.coords || '[0,0,0,0]');
            if (manualSection) {
                manualSection.style.display = 'block';
                document.getElementById('manualX').value = coords[0];
                document.getElementById('manualY').value = coords[1];
                document.getElementById('manualWidth').value = coords[2] - coords[0];
                document.getElementById('manualHeight').value = coords[3] - coords[1];
                document.getElementById('manualShowOnTop').checked = cam.classList.contains('show-on-top');
            }
        } else {
            cam.style.zIndex = cam.classList.contains('show-on-top') ? '5' : '1';
            cam.style.boxShadow = 'none';
        }
    });
}

function setupDragAndResize(cameraDiv, canvas) {
    const resizeHandle = cameraDiv.querySelector('.preview-resize-handle');

    cameraDiv.addEventListener('mousedown', (e) => {
        if (e.target === resizeHandle || e.target.closest('.preview-resize-handle')) return;
        e.preventDefault();
        e.stopPropagation();

        const index = parseInt(cameraDiv.dataset.index, 10);
        selectPreviewCamera(index);

        const canvasRect = canvas.getBoundingClientRect();
        const rect = cameraDiv.getBoundingClientRect();

        previewState.dragging = cameraDiv;
        previewState.canvasRect = canvasRect;
        previewState.startX = e.clientX;
        previewState.startY = e.clientY;
        previewState.startLeft = rect.left - canvasRect.left;
        previewState.startTop = rect.top - canvasRect.top;
        previewState.startWidth = rect.width;
        previewState.startHeight = rect.height;
        previewState.dragStartCoords = JSON.parse(cameraDiv.dataset.coords || '[0,0,0,0]');

        // Cache other camera bounds once on drag start to avoid per-frame DOM reflows
        previewState.otherCameraRects = Array.from(canvas.querySelectorAll('.preview-camera'))
            .filter(cam => cam !== cameraDiv)
            .map(cam => {
                const r = cam.getBoundingClientRect();
                const left = r.left - canvasRect.left;
                const top = r.top - canvasRect.top;
                return { left, top, right: left + r.width, bottom: top + r.height };
            });

        cameraDiv.style.cursor = 'grabbing';
    });

    if (resizeHandle) {
        resizeHandle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();

            const index = parseInt(cameraDiv.dataset.index, 10);
            selectPreviewCamera(index);

            const canvasRect = canvas.getBoundingClientRect();
            const rect = cameraDiv.getBoundingClientRect();

            previewState.resizing = cameraDiv;
            previewState.canvasRect = canvasRect;
            previewState.startX = e.clientX;
            previewState.startY = e.clientY;
            previewState.startLeft = rect.left - canvasRect.left;
            previewState.startTop = rect.top - canvasRect.top;
            previewState.startWidth = rect.width;
            previewState.startHeight = rect.height;
            previewState.dragStartCoords = JSON.parse(cameraDiv.dataset.coords || '[0,0,0,0]');
        });
    }
}

// Reusable snap guide elements
let _snapGuidePool = [];

function showSnapGuides(guides, canvasRect) {
    const canvas = document.getElementById('previewCanvas');
    if (!canvas) return;

    // Remove stale guides if canvas was cleared
    _snapGuidePool = _snapGuidePool.filter(el => el.parentElement === canvas);

    for (let i = 0; i < guides.length; i++) {
        let line = _snapGuidePool[i];
        if (!line) {
            line = document.createElement('div');
            line.className = 'snap-guide';
            canvas.appendChild(line);
            _snapGuidePool.push(line);
        }
        const guide = guides[i];
        line.style.display = 'block';
        if (guide.type === 'vertical') {
            line.style.left = `${(guide.position / canvasRect.width) * 100}%`;
            line.style.top = '0';
            line.style.width = '2px';
            line.style.height = '100%';
        } else {
            line.style.left = '0';
            line.style.top = `${(guide.position / canvasRect.height) * 100}%`;
            line.style.width = '100%';
            line.style.height = '2px';
        }
    }

    for (let i = guides.length; i < _snapGuidePool.length; i++) {
        _snapGuidePool[i].style.display = 'none';
    }
}

function clearSnapGuides() {
    _snapGuidePool.forEach(g => { g.style.display = 'none'; });
}

// Global mouse move handler (zero per-frame getBoundingClientRect calls)
document.addEventListener('mousemove', (e) => {
    if (!previewState.dragging && !previewState.resizing) return;

    const canvasRect = previewState.canvasRect;
    if (!canvasRect || canvasRect.width <= 0 || canvasRect.height <= 0) return;

    const snapThreshold = 10;
    const scaleX = previewState.screenWidth / canvasRect.width;
    const scaleY = previewState.screenHeight / canvasRect.height;

    if (previewState.dragging) {
        const deltaX = e.clientX - previewState.startX;
        const deltaY = e.clientY - previewState.startY;

        let newLeft = previewState.startLeft + deltaX;
        let newTop = previewState.startTop + deltaY;

        const draggedWidth = previewState.startWidth;
        const draggedHeight = previewState.startHeight;

        let snapX = null;
        let snapY = null;
        const snapGuides = [];

        // Snap to canvas edges
        if (Math.abs(newLeft) < snapThreshold) {
            snapX = 0;
            snapGuides.push({ type: 'vertical', position: 0 });
        } else if (Math.abs((newLeft + draggedWidth) - canvasRect.width) < snapThreshold) {
            snapX = canvasRect.width - draggedWidth;
            snapGuides.push({ type: 'vertical', position: canvasRect.width });
        }

        if (Math.abs(newTop) < snapThreshold) {
            snapY = 0;
            snapGuides.push({ type: 'horizontal', position: 0 });
        } else if (Math.abs((newTop + draggedHeight) - canvasRect.height) < snapThreshold) {
            snapY = canvasRect.height - draggedHeight;
            snapGuides.push({ type: 'horizontal', position: canvasRect.height });
        }

        // Snap to other cached cameras
        for (const other of previewState.otherCameraRects) {
            if (snapX === null) {
                if (Math.abs(newLeft - other.left) < snapThreshold) {
                    snapX = other.left;
                    snapGuides.push({ type: 'vertical', position: other.left });
                } else if (Math.abs(newLeft - other.right) < snapThreshold) {
                    snapX = other.right;
                    snapGuides.push({ type: 'vertical', position: other.right });
                } else if (Math.abs((newLeft + draggedWidth) - other.left) < snapThreshold) {
                    snapX = other.left - draggedWidth;
                    snapGuides.push({ type: 'vertical', position: other.left });
                } else if (Math.abs((newLeft + draggedWidth) - other.right) < snapThreshold) {
                    snapX = other.right - draggedWidth;
                    snapGuides.push({ type: 'vertical', position: other.right });
                }
            }
            if (snapY === null) {
                if (Math.abs(newTop - other.top) < snapThreshold) {
                    snapY = other.top;
                    snapGuides.push({ type: 'horizontal', position: other.top });
                } else if (Math.abs(newTop - other.bottom) < snapThreshold) {
                    snapY = other.bottom;
                    snapGuides.push({ type: 'horizontal', position: other.bottom });
                } else if (Math.abs((newTop + draggedHeight) - other.top) < snapThreshold) {
                    snapY = other.top - draggedHeight;
                    snapGuides.push({ type: 'horizontal', position: other.top });
                } else if (Math.abs((newTop + draggedHeight) - other.bottom) < snapThreshold) {
                    snapY = other.bottom - draggedHeight;
                    snapGuides.push({ type: 'horizontal', position: other.bottom });
                }
            }
        }

        if (snapX !== null) newLeft = snapX;
        if (snapY !== null) newTop = snapY;

        const constrainedLeft = Math.max(0, Math.min(newLeft, canvasRect.width - draggedWidth));
        const constrainedTop = Math.max(0, Math.min(newTop, canvasRect.height - draggedHeight));

        // Preserve exact pixel width & height from drag start to prevent +/-1px rounding drift
        const [origX1, origY1, origX2, origY2] = previewState.dragStartCoords;
        const origW = Math.min(origX2 - origX1, previewState.screenWidth);
        const origH = Math.min(origY2 - origY1, previewState.screenHeight);

        const x1 = Math.max(0, Math.min(Math.round(constrainedLeft * scaleX), previewState.screenWidth - origW));
        const y1 = Math.max(0, Math.min(Math.round(constrainedTop * scaleY), previewState.screenHeight - origH));
        const x2 = x1 + origW;
        const y2 = y1 + origH;

        const index = parseInt(previewState.dragging.dataset.index, 10);
        showSnapGuides(snapGuides, canvasRect);
        _applyCameraVisuals(previewState.dragging, index, [x1, y1, x2, y2]);

        previewState.hasChanges = true;
        updatePreviewInfo();
    }

    if (previewState.resizing) {
        const deltaX = e.clientX - previewState.startX;
        const deltaY = e.clientY - previewState.startY;

        const minCssW = Math.max(20, 10 / scaleX);
        const minCssH = Math.max(20, 10 / scaleY);
        const maxCssW = Math.max(minCssW, canvasRect.width - previewState.startLeft);
        const maxCssH = Math.max(minCssH, canvasRect.height - previewState.startTop);

        const constrainedWidth = Math.max(minCssW, Math.min(previewState.startWidth + deltaX, maxCssW));
        const constrainedHeight = Math.max(minCssH, Math.min(previewState.startHeight + deltaY, maxCssH));

        const [origX1, origY1] = previewState.dragStartCoords;
        const x1 = Math.max(0, Math.min(origX1, previewState.screenWidth - 10));
        const y1 = Math.max(0, Math.min(origY1, previewState.screenHeight - 10));
        const x2 = Math.max(x1 + 10, Math.min(Math.round(x1 + constrainedWidth * scaleX), previewState.screenWidth));
        const y2 = Math.max(y1 + 10, Math.min(Math.round(y1 + constrainedHeight * scaleY), previewState.screenHeight));

        const index = parseInt(previewState.resizing.dataset.index, 10);
        _applyCameraVisuals(previewState.resizing, index, [x1, y1, x2, y2]);

        previewState.hasChanges = true;
        updatePreviewInfo();
    }
});

document.addEventListener('mouseup', () => {
    if (previewState.dragging) {
        previewState.dragging.style.cursor = 'grab';
        previewState.dragging = null;
        previewState.otherCameraRects = [];
        clearSnapGuides();
        updatePreviewSaveButton();
    }
    if (previewState.resizing) {
        previewState.resizing = null;
        updatePreviewSaveButton();
    }
});

// Arrow Key Fine-tuning
document.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    if (previewState.selectedCamera === null || previewState.dragging || previewState.resizing) return;

    // Do not hijack arrow keys while typing inside an input/select/textarea
    const activeTag = e.target && e.target.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT' || (e.target && e.target.isContentEditable)) {
        return;
    }

    const modal = document.getElementById('previewModal');
    if (!modal || !modal.classList.contains('active')) return;

    const camDiv = document.querySelector(`.preview-camera[data-index="${previewState.selectedCamera}"]`);
    if (!camDiv) return;

    let [x1, y1, x2, y2] = JSON.parse(camDiv.dataset.coords || '[0,0,0,0]');
    const step = e.shiftKey ? 10 : 1;
    let moved = false;

    if (e.key === 'ArrowLeft') {
        const newX1 = Math.max(0, x1 - step);
        const diff = x1 - newX1;
        x1 = newX1;
        x2 -= diff;
        moved = diff !== 0;
    } else if (e.key === 'ArrowRight') {
        const newX2 = Math.min(previewState.screenWidth, x2 + step);
        const diff = newX2 - x2;
        x2 = newX2;
        x1 += diff;
        moved = diff !== 0;
    } else if (e.key === 'ArrowUp') {
        const newY1 = Math.max(0, y1 - step);
        const diff = y1 - newY1;
        y1 = newY1;
        y2 -= diff;
        moved = diff !== 0;
    } else if (e.key === 'ArrowDown') {
        const newY2 = Math.min(previewState.screenHeight, y2 + step);
        const diff = newY2 - y2;
        y2 = newY2;
        y1 += diff;
        moved = diff !== 0;
    }

    e.preventDefault();
    if (moved) {
        _applyCameraVisuals(camDiv, previewState.selectedCamera, [x1, y1, x2, y2]);
        previewState.hasChanges = true;
        updatePreviewInfo();
        updatePreviewSaveButton();
    }
});

function updatePreviewInfo() {
    if (state.currentScreenIndex === null) return;
    const screen = state.config.essentials.screens[state.currentScreenIndex];
    if (!screen) return;

    const activeCount = screen.streams.filter(s => !s.disabled).length;
    const changedText = previewState.hasChanges ? ' • Unapplied changes' : '';
    const resEl = document.getElementById('previewResolution');
    if (resEl) {
        resEl.textContent = `${previewState.screenWidth}x${previewState.screenHeight} • ${activeCount} active camera${activeCount !== 1 ? 's' : ''}${changedText}`;
    }
}

function updatePreviewSaveButton() {
    const container = document.querySelector('#previewModal .preview-header-actions') || document.querySelector('#previewModal .modal-header');
    if (!container) return;

    let applyBtn = document.getElementById('previewApplyBtn');
    if (previewState.hasChanges && !applyBtn) {
        applyBtn = document.createElement('button');
        applyBtn.id = 'previewApplyBtn';
        applyBtn.className = 'btn btn-primary';
        applyBtn.textContent = 'Apply Changes';
        applyBtn.addEventListener('click', applyPreviewChanges);
        container.insertBefore(applyBtn, document.getElementById('previewModalOk'));
    } else if (!previewState.hasChanges && applyBtn) {
        applyBtn.remove();
    }
}

window.applyPreviewChanges = function () {
    const screen = state.config.essentials.screens[state.currentScreenIndex];
    if (!screen || !previewState.draftStreams) return;

    previewState.draftStreams.forEach((draft, index) => {
        const stream = screen.streams[index];
        if (!stream) return;
        if (draft.coords && draft.coords.length === 4) {
            stream.force_coordinates = [...draft.coords];
        }
        if (draft.modifiedShowOnTop) {
            stream.showontop = draft.showontop;
            draft.originalShowOnTop = draft.showontop;
            draft.modifiedShowOnTop = false;
        }
    });

    state.resolution = { width: previewState.screenWidth, height: previewState.screenHeight };
    previewState.hasChanges = false;
    updatePreviewInfo();
    updatePreviewSaveButton();
    renderCamerasList();
    markAsChanged();
    showToast('Changes Applied', 'Layout positions and resolution updated. Save Config to persist.', 'success');
};

window.closePreviewModalDraggable = function () {
    if (previewState.hasChanges) {
        if (!confirm('You have unapplied layout changes. Discard them?')) {
            return;
        }
    }

    clearSnapGuides();
    const manualSection = document.getElementById('manualEntrySection');
    if (manualSection) manualSection.style.display = 'none';

    document.getElementById('previewModal').classList.remove('active');
    previewState.hasChanges = false;
    previewState.selectedCamera = null;
    previewState.draftStreams = null;
    const applyBtn = document.getElementById('previewApplyBtn');
    if (applyBtn) applyBtn.remove();
};

// Event Listeners for Resolution, Grid, and Manual Entry
function initPreviewControls() {
    const resPreset = document.getElementById('resPreset');
    const resWidth = document.getElementById('resWidth');
    const resHeight = document.getElementById('resHeight');
    const customInputs = document.getElementById('customResInputs');
    const toggleGrid = document.getElementById('toggleGrid');
    const grid = document.getElementById('previewGrid');

    if (!resPreset || !resWidth || !resHeight || !customInputs || !toggleGrid || !grid) return;
    if (resPreset.dataset.initialized) return;
    resPreset.dataset.initialized = 'true';

    resPreset.addEventListener('change', () => {
        if (resPreset.value === 'custom') {
            customInputs.style.display = 'flex';
        } else {
            customInputs.style.display = 'none';
            const [w, h] = resPreset.value.split('x').map(n => parseInt(n, 10));
            previewState.screenWidth = w;
            previewState.screenHeight = h;
            previewState.hasChanges = true;
            showScreenPreviewDraggable();
        }
    });

    const handleCustomRes = () => {
        const w = parseInt(resWidth.value, 10);
        const h = parseInt(resHeight.value, 10);
        previewState.screenWidth = Number.isFinite(w) && w >= 100 ? w : 1920;
        previewState.screenHeight = Number.isFinite(h) && h >= 100 ? h : 1080;
        previewState.hasChanges = true;
        showScreenPreviewDraggable();
    };

    resWidth.addEventListener('change', handleCustomRes);
    resHeight.addEventListener('change', handleCustomRes);

    toggleGrid.addEventListener('change', () => {
        grid.classList.toggle('active', toggleGrid.checked);
    });

    // Manual Entry Listeners
    const manualX = document.getElementById('manualX');
    const manualY = document.getElementById('manualY');
    const manualW = document.getElementById('manualWidth');
    const manualH = document.getElementById('manualHeight');
    const manualTop = document.getElementById('manualShowOnTop');

    const handleManualChange = () => {
        if (previewState.selectedCamera === null) return;
        const camDiv = document.querySelector(`.preview-camera[data-index="${previewState.selectedCamera}"]`);
        if (!camDiv) return;

        const x = parseInt(manualX.value, 10);
        const y = parseInt(manualY.value, 10);
        const w = parseInt(manualW.value, 10);
        const h = parseInt(manualH.value, 10);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return;

        const x1 = Math.max(0, Math.min(x, previewState.screenWidth - 10));
        const y1 = Math.max(0, Math.min(y, previewState.screenHeight - 10));
        const x2 = Math.max(x1 + 10, Math.min(x1 + Math.max(10, w), previewState.screenWidth));
        const y2 = Math.max(y1 + 10, Math.min(y1 + Math.max(10, h), previewState.screenHeight));

        // Update canvas & sidebar without clobbering the user's cursor in the focused input
        const width = x2 - x1;
        const height = y2 - y1;
        camDiv.style.left = `${(x1 / previewState.screenWidth) * 100}%`;
        camDiv.style.top = `${(y1 / previewState.screenHeight) * 100}%`;
        camDiv.style.width = `${(width / previewState.screenWidth) * 100}%`;
        camDiv.style.height = `${(height / previewState.screenHeight) * 100}%`;
        camDiv.dataset.coords = JSON.stringify([x1, y1, x2, y2]);

        const coordsElements = camDiv.querySelectorAll('.preview-camera-coords');
        if (coordsElements.length >= 2) {
            coordsElements[0].textContent = `${width}x${height}px`;
            coordsElements[1].textContent = `[${x1}, ${y1}, ${x2}, ${y2}]`;
        }

        const listItem = document.querySelector(`.preview-camera-item[data-index="${previewState.selectedCamera}"]`);
        if (listItem) {
            const info = listItem.querySelector('.preview-camera-item-info');
            if (info) info.textContent = `${width}x${height}px • [${x1}, ${y1}, ${x2}, ${y2}]`;
        }

        if (previewState.draftStreams && previewState.draftStreams.has(previewState.selectedCamera)) {
            previewState.draftStreams.get(previewState.selectedCamera).coords = [x1, y1, x2, y2];
        }

        previewState.hasChanges = true;
        updatePreviewInfo();
        updatePreviewSaveButton();
    };

    [manualX, manualY, manualW, manualH].forEach(el => {
        if (el) el.addEventListener('input', handleManualChange);
    });

    if (manualTop) {
        manualTop.addEventListener('change', () => {
            if (previewState.selectedCamera === null) return;
            const camDiv = document.querySelector(`.preview-camera[data-index="${previewState.selectedCamera}"]`);
            if (!camDiv) return;

            camDiv.classList.toggle('show-on-top', manualTop.checked);
            if (previewState.draftStreams && previewState.draftStreams.has(previewState.selectedCamera)) {
                const draft = previewState.draftStreams.get(previewState.selectedCamera);
                draft.showontop = manualTop.checked;
                draft.modifiedShowOnTop = true;
            }

            previewState.hasChanges = true;
            updatePreviewInfo();
            updatePreviewSaveButton();
        });
    }
}

document.addEventListener('DOMContentLoaded', initPreviewControls);
