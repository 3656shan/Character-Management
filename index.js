import {
    eventSource,
    event_types,
    saveSettingsDebounced,
    setExtensionPrompt,
    extension_prompt_types,
} from '../../../../script.js';
import { extension_settings, getContext } from '../../../extensions.js';

const EXT_NAME = 'personaPlus';
const PROMPT_KEY = 'persona_plus_sub_prompt';

const DEFAULT_SETTINGS = {
    tags: {},           // { [avatarId]: string[] }
    globalTags: [],     // string[]
    subLibrary: [],     // Array<{ id: string, name: string, content: string, ownerName: string, updatedAt: number }>
    defaultSubMap: {},  // { [mainPersonaId]: Array<{ id: string, templateId?: string, name: string, content: string }> }
    charSubMap: {},     // { [charAvatar]: { [mainPersonaId]: Array<{ id: string, templateId?: string, name: string, content: string }> } }
    activeFilterTags: [], // string[] | ['__UNTAGGED__']
};

let isRendering = false;
let editingSubId = null;
let selectedTemplateId = null;
let renderTimer = null;

function getSettings() {
    if (!extension_settings[EXT_NAME]) {
        extension_settings[EXT_NAME] = structuredClone(DEFAULT_SETTINGS);
    }
    const s = extension_settings[EXT_NAME];
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (s[key] === undefined) {
            s[key] = structuredClone(DEFAULT_SETTINGS[key]);
        }
    }

    // 兼容迁移旧版 subPersonas / activeSubs 数据到 subLibrary + defaultSubMap
    if (s.subPersonas && Object.keys(s.subPersonas).length > 0 && s.subLibrary.length === 0) {
        for (const [ownerId, list] of Object.entries(s.subPersonas)) {
            const ownerName = getPersonaDisplayName(ownerId);
            for (const item of list) {
                s.subLibrary.push({
                    id: item.id,
                    name: item.name,
                    content: item.content,
                    ownerName,
                    updatedAt: item.updatedAt || Date.now(),
                });
                const wasActive = (s.activeSubs?.[ownerId] || []).includes(item.id);
                if (wasActive) {
                    if (!s.defaultSubMap[ownerId]) s.defaultSubMap[ownerId] = [];
                    s.defaultSubMap[ownerId].push({
                        id: item.id,
                        templateId: item.id,
                        name: item.name,
                        content: item.content,
                    });
                }
            }
        }
        delete s.subPersonas;
        delete s.activeSubs;
        saveSettings();
    }

    return s;
}

function saveSettings() {
    saveSettingsDebounced();
}

function generateId(prefix = 'sub_') {
    return prefix + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function isFocusInsidePluginInput(containerEl = null) {
    const active = document.activeElement;
    if (!active) return false;
    const isInput = active.tagName === 'INPUT' || active.tagName === 'TEXTAREA';
    if (!isInput) return false;
    if (containerEl) return containerEl.contains(active);
    return Boolean(active.closest('.pp-detail-box, .pp-card-tags-wrap, .pp-tag-filter-bar'));
}

/* =========================================================
 * DOM 选择器兼容层
 * ========================================================= */

function getPersonaListContainer() {
    return document.getElementById('user_avatar_block')
        || document.getElementById('user_persona_list');
}

function getPersonaCardElements() {
    const container = getPersonaListContainer();
    if (!container) return [];
    return Array.from(container.children).filter(el =>
        el.classList.contains('avatar-container')
        || el.classList.contains('persona_management_item')
    );
}

function getCardAvatarId(card) {
    if (!card) return '';
    const direct = card.getAttribute('imgfile')
        || card.getAttribute('data-avatar-id')
        || card.dataset?.avatarId
        || card.getAttribute('data-avatar');
    if (direct) return direct;

    const innerWithAttr = card.querySelector('[imgfile], [data-avatar-id]');
    if (innerWithAttr) {
        const innerId = innerWithAttr.getAttribute('imgfile') || innerWithAttr.getAttribute('data-avatar-id');
        if (innerId) return innerId;
    }

    const img = card.querySelector('img');
    if (img?.src) {
        try {
            const url = new URL(img.src, window.location.origin);
            const nameParam = url.searchParams.get('name');
            if (nameParam) return nameParam;
            const last = url.pathname.split('/').pop();
            if (last) return decodeURIComponent(last);
        } catch {
            // ignore
        }
    }
    return '';
}

function getPersonaDescriptionEl() {
    return document.getElementById('persona_description')
        || document.querySelector('#persona-management-block textarea')
        || document.querySelector('#PersonaManagement textarea')
        || document.querySelector('textarea[name="persona_description"]');
}

function getCurrentMainPersonaId() {
    const container = getPersonaListContainer();
    if (container) {
        const selected = container.querySelector('.avatar-container.selected, .persona_management_item.selected');
        const id = getCardAvatarId(selected);
        if (id) return id;
    }
    const ctx = getContext();
    if (ctx?.powerUserSettings?.default_persona) {
        return ctx.powerUserSettings.default_persona;
    }
    return ctx?.userAvatar || '';
}

function getPersonaDisplayName(avatarId) {
    if (!avatarId) return '未命名人设';
    const ctx = getContext();
    const personas = ctx?.powerUserSettings?.personas;
    if (personas && personas[avatarId]) {
        return personas[avatarId];
    }
    const cards = getPersonaCardElements();
    for (const c of cards) {
        if (getCardAvatarId(c) === avatarId) {
            const nameEl = c.querySelector('.ch_name, .persona_name');
            if (nameEl?.textContent?.trim()) return nameEl.textContent.trim();
        }
    }
    return avatarId.replace(/\.[^/.]+$/, '');
}

function getCurrentCharContext() {
    const ctx = getContext();
    if (ctx?.characterId !== undefined && ctx?.characters?.[ctx.characterId]) {
        const ch = ctx.characters[ctx.characterId];
        return {
            avatar: ch.avatar || '',
            name: ch.name || '',
        };
    }
    return { avatar: '', name: '' };
}

/**
 * 获取当前生效的次设定列表（按当前角色独立；未进角色时读取默认列表）
 */
function getActiveSubList(mainId) {
    if (!mainId) return [];
    const s = getSettings();
    const { avatar: charAvatar } = getCurrentCharContext();
    if (charAvatar) {
        return s.charSubMap?.[charAvatar]?.[mainId] || [];
    }
    return s.defaultSubMap?.[mainId] || [];
}

function setActiveSubList(mainId, list) {
    if (!mainId) return;
    const s = getSettings();
    const { avatar: charAvatar } = getCurrentCharContext();
    if (charAvatar) {
        if (!s.charSubMap[charAvatar]) s.charSubMap[charAvatar] = {};
        s.charSubMap[charAvatar][mainId] = list;
    } else {
        s.defaultSubMap[mainId] = list;
    }
}

function refreshSubPersonaPrompt() {
    const mainId = getCurrentMainPersonaId();
    if (!mainId) {
        setExtensionPrompt(PROMPT_KEY, '', extension_prompt_types.IN_PROMPT, 0);
        return;
    }

    const list = getActiveSubList(mainId);
    const activeTexts = list
        .filter(item => item.content?.trim())
        .map(item => item.content.trim());

    if (activeTexts.length === 0) {
        setExtensionPrompt(PROMPT_KEY, '', extension_prompt_types.IN_PROMPT, 0);
    } else {
        const combined = `[Supplemental Persona Details]\n${activeTexts.join('\n')}`;
        setExtensionPrompt(PROMPT_KEY, combined, extension_prompt_types.IN_PROMPT, 0);
    }
}

/* =========================================================
 * 标签逻辑
 * ========================================================= */

function addTagToPersona(avatarId, rawTag) {
    const tag = (rawTag || '').trim();
    if (!avatarId || !tag) return false;

    const s = getSettings();
    if (!s.tags[avatarId]) s.tags[avatarId] = [];
    if (!s.tags[avatarId].includes(tag)) {
        s.tags[avatarId].push(tag);
    }
    if (!s.globalTags.includes(tag)) {
        s.globalTags.push(tag);
    }
    saveSettings();
    syncAllTagViews();
    return true;
}

function removeTagFromPersona(avatarId, tag) {
    const s = getSettings();
    if (!s.tags[avatarId]) return;
    s.tags[avatarId] = s.tags[avatarId].filter(t => t !== tag);
    if (s.tags[avatarId].length === 0) {
        delete s.tags[avatarId];
    }
    saveSettings();
    syncAllTagViews();
}

function deleteGlobalTag(tag) {
    const s = getSettings();
    s.globalTags = s.globalTags.filter(t => t !== tag);
    s.activeFilterTags = (s.activeFilterTags || []).filter(t => t !== tag);
    for (const avatarId of Object.keys(s.tags)) {
        s.tags[avatarId] = s.tags[avatarId].filter(t => t !== tag);
        if (s.tags[avatarId].length === 0) {
            delete s.tags[avatarId];
        }
    }
    saveSettings();
    syncAllTagViews();
}

function createTagCombobox(avatarId, isCompact = false) {
    const wrap = document.createElement('div');
    wrap.className = `pp-combobox-wrap ${isCompact ? 'pp-compact' : ''}`;

    const row = document.createElement('div');
    row.className = 'pp-combobox-row';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'pp-combobox-input';
    input.placeholder = '输入标签按回车，或点▼选择';
    input.setAttribute('enterkeyhint', 'done');

    const arrow = document.createElement('span');
    arrow.className = 'pp-combobox-arrow';
    arrow.textContent = '▼';
    arrow.title = '选择或删除已有标签';

    const menu = document.createElement('div');
    menu.className = 'pp-dropdown-menu';

    function renderDropdown() {
        const s = getSettings();
        const existing = s.tags[avatarId] || [];
        const allTags = Array.from(new Set([
            ...(s.globalTags || []),
            ...Object.values(s.tags || {}).flat(),
        ]));
        s.globalTags = allTags;

        menu.innerHTML = '';

        if (allTags.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'pp-dropdown-empty';
            empty.textContent = '暂无写过的标签，请先输入回车添加';
            menu.appendChild(empty);
            return;
        }

        for (const tag of allTags) {
            const alreadyAdded = existing.includes(tag);
            const item = document.createElement('div');
            item.className = 'pp-dropdown-item';
            item.innerHTML = `
                <span>${escapeHtml(tag)}</span>
                <span class="pp-dropdown-item-actions">
                    <span class="pp-dropdown-item-meta">${alreadyAdded ? '已添加' : '+ 添加'}</span>
                    <span class="pp-dropdown-del" title="彻底删除此标签">删除</span>
                </span>
            `;

            item.addEventListener('pointerdown', (e) => e.stopPropagation());
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                if (e.target.classList.contains('pp-dropdown-del')) {
                    deleteGlobalTag(tag);
                    renderDropdown();
                    return;
                }
                if (!alreadyAdded) {
                    addTagToPersona(avatarId, tag);
                    menu.classList.remove('open');
                }
            });
            menu.appendChild(item);
        }
    }

    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('pointerdown', (e) => e.stopPropagation());
    input.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });

    function handleEnterSubmit(e) {
        if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            if (addTagToPersona(avatarId, input.value)) {
                input.value = '';
            }
            requestAnimationFrame(() => input.focus());
        }
    }

    input.addEventListener('keydown', handleEnterSubmit);
    input.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
        }
    });

    arrow.addEventListener('pointerdown', (e) => e.stopPropagation());
    arrow.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
    arrow.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const isOpen = menu.classList.contains('open');
        closeAllDropdowns();
        if (!isOpen) {
            renderDropdown();
            menu.classList.add('open');
        }
    });

    row.appendChild(input);
    row.appendChild(arrow);
    wrap.appendChild(row);
    wrap.appendChild(menu);
    return wrap;
}

function closeAllDropdowns() {
    document.querySelectorAll('.pp-dropdown-menu.open').forEach(el => el.classList.remove('open'));
}

/* =========================================================
 * 列表区渲染：顶部标签筛选栏 + 卡片直显标签
 * ========================================================= */

function renderFilterBar() {
    const listEl = getPersonaListContainer();
    if (!listEl || !listEl.parentNode) return;

    let bar = document.getElementById('pp-tag-filter-bar');
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'pp-tag-filter-bar';
        bar.className = 'pp-tag-filter-bar';
        listEl.parentNode.insertBefore(bar, listEl);
    }

    const s = getSettings();
    const allTags = Array.from(new Set([
        ...(s.globalTags || []),
        ...Object.values(s.tags || {}).flat(),
    ]));
    s.globalTags = allTags;
    const active = s.activeFilterTags || [];

    bar.innerHTML = '<span class="pp-filter-label">☆ 标签筛选:</span>';

    const allChip = document.createElement('span');
    allChip.className = `pp-filter-chip ${active.length === 0 ? 'active' : ''}`;
    allChip.textContent = '全部';
    allChip.addEventListener('click', () => {
        s.activeFilterTags = [];
        saveSettings();
        renderFilterBar();
        applyListFilter();
    });
    bar.appendChild(allChip);

    const untaggedChip = document.createElement('span');
    untaggedChip.className = `pp-filter-chip ${active.includes('__UNTAGGED__') ? 'active' : ''}`;
    untaggedChip.textContent = '无标签';
    untaggedChip.addEventListener('click', () => {
        if (active.includes('__UNTAGGED__')) {
            s.activeFilterTags = [];
        } else {
            s.activeFilterTags = ['__UNTAGGED__'];
        }
        saveSettings();
        renderFilterBar();
        applyListFilter();
    });
    bar.appendChild(untaggedChip);

    for (const tag of allTags) {
        const chip = document.createElement('span');
        chip.className = `pp-filter-chip ${active.includes(tag) ? 'active' : ''}`;
        chip.textContent = tag;
        chip.addEventListener('click', () => {
            let next = active.filter(t => t !== '__UNTAGGED__');
            if (next.includes(tag)) {
                next = next.filter(t => t !== tag);
            } else {
                next.push(tag);
            }
            s.activeFilterTags = next;
            saveSettings();
            renderFilterBar();
            applyListFilter();
        });
        bar.appendChild(chip);
    }
}

function applyListFilter() {
    const s = getSettings();
    const active = s.activeFilterTags || [];
    const items = getPersonaCardElements();
    let visibleCount = 0;

    const setCardHidden = (card, hide) => {
        card.classList.toggle('pp-card-hidden-by-filter', hide);
        if (hide) {
            card.style.setProperty('display', 'none', 'important');
        } else {
            card.style.removeProperty('display');
        }
    };

    items.forEach(card => {
        const avatarId = getCardAvatarId(card);
        if (!avatarId || active.length === 0) {
            setCardHidden(card, false);
            visibleCount++;
            return;
        }
        const cardTags = s.tags[avatarId] || [];
        if (active.includes('__UNTAGGED__')) {
            const hide = cardTags.length > 0;
            setCardHidden(card, hide);
            if (!hide) visibleCount++;
            return;
        }
        const matched = active.every(t => cardTags.includes(t));
        setCardHidden(card, !matched);
        if (matched) visibleCount++;
    });

    const listEl = getPersonaListContainer();
    if (!listEl || !listEl.parentNode) return;
    let hint = document.getElementById('pp-filter-empty-hint');

    if (active.length > 0 && visibleCount === 0 && items.length > 0) {
        if (!hint) {
            hint = document.createElement('div');
            hint.id = 'pp-filter-empty-hint';
            hint.className = 'pp-filter-empty-hint';
            listEl.parentNode.insertBefore(hint, listEl);
        }
        hint.innerHTML = `
            <span>当前页没有匹配所选标签的人设（可能在其他分页，请翻页查看）</span>
            <button type="button" class="pp-btn" id="pp-reset-filter-btn">显示全部</button>
        `;
        hint.querySelector('#pp-reset-filter-btn').addEventListener('click', () => {
            s.activeFilterTags = [];
            saveSettings();
            renderFilterBar();
            applyListFilter();
        });
        hint.style.display = 'flex';
    } else if (hint) {
        hint.style.display = 'none';
    }
}

function renderCardTagChipsInto(wrap, avatarId, onReRender) {
    const s = getSettings();
    const wasInputOpen = wrap.dataset.inputOpen === 'true';

    if (isFocusInsidePluginInput(wrap)) {
        const chipsContainer = wrap.querySelector('.pp-card-chips-inner');
        if (chipsContainer) {
            chipsContainer.innerHTML = '';
            const cardTags = s.tags[avatarId] || [];
            for (const tag of cardTags) {
                const chip = document.createElement('span');
                chip.className = 'pp-tag-chip';
                chip.innerHTML = `<span>${escapeHtml(tag)}</span><span class="pp-tag-remove" title="移除标签">×</span>`;
                chip.querySelector('.pp-tag-remove').addEventListener('click', (e) => {
                    e.stopPropagation();
                    removeTagFromPersona(avatarId, tag);
                });
                chipsContainer.appendChild(chip);
            }
            return;
        }
    }

    wrap.innerHTML = '';
    const chipsContainer = document.createElement('span');
    chipsContainer.className = 'pp-card-chips-inner';
    chipsContainer.style.cssText = 'display:inline-flex;flex-wrap:wrap;gap:5px;align-items:center;';

    const cardTags = s.tags[avatarId] || [];
    for (const tag of cardTags) {
        const chip = document.createElement('span');
        chip.className = 'pp-tag-chip';
        chip.innerHTML = `<span>${escapeHtml(tag)}</span><span class="pp-tag-remove" title="移除标签">×</span>`;
        chip.querySelector('.pp-tag-remove').addEventListener('pointerdown', (e) => e.stopPropagation());
        chip.querySelector('.pp-tag-remove').addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            removeTagFromPersona(avatarId, tag);
        });
        chipsContainer.appendChild(chip);
    }
    wrap.appendChild(chipsContainer);

    const addBtn = document.createElement('span');
    addBtn.className = 'pp-card-add-tag-btn';
    addBtn.textContent = wasInputOpen ? '−' : '+';
    addBtn.title = '在此人设添加标签';
    addBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    addBtn.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
    addBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        wrap.dataset.inputOpen = wrap.dataset.inputOpen === 'true' ? 'false' : 'true';
        onReRender();
        if (wrap.dataset.inputOpen === 'true') {
            wrap.querySelector('.pp-combobox-input')?.focus();
        }
    });
    wrap.appendChild(addBtn);

    if (wasInputOpen) {
        const combo = createTagCombobox(avatarId, true);
        wrap.appendChild(combo);
    }
}

function renderCardsTags() {
    const items = getPersonaCardElements();

    items.forEach(card => {
        const avatarId = getCardAvatarId(card);
        if (!avatarId) return;

        card.querySelectorAll('.pp-card-tags-wrap').forEach(el => {
            if (el.parentElement !== card) el.remove();
        });

        let wrap = Array.from(card.children).find(el => el.classList.contains('pp-card-tags-wrap'));
        if (!wrap) {
            wrap = document.createElement('div');
            wrap.className = 'pp-card-tags-wrap';
            wrap.addEventListener('pointerdown', (e) => e.stopPropagation());
            wrap.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
            wrap.addEventListener('click', (e) => e.stopPropagation());
            card.appendChild(wrap);
        }

        renderCardTagChipsInto(wrap, avatarId, () => {
            isRendering = true;
            try {
                renderCardsTags();
            } finally {
                setTimeout(() => { isRendering = false; }, 50);
            }
        });
    });

    applyListFilter();
}

function syncAllTagViews() {
    isRendering = true;
    try {
        renderFilterBar();
        renderCardsTags();
        renderDetailTagsBox();
    } finally {
        setTimeout(() => { isRendering = false; }, 50);
    }
}

/* =========================================================
 * 详情页渲染：标签管理 + 次设定管理
 * ========================================================= */

function renderDetailTagChipsOnly(listWrap, mainId) {
    const s = getSettings();
    const currentTags = s.tags[mainId] || [];
    listWrap.innerHTML = '';

    if (currentTags.length === 0) {
        const empty = document.createElement('span');
        empty.style.cssText = 'font-size:12px;opacity:0.6;';
        empty.textContent = '暂无标签';
        listWrap.appendChild(empty);
    } else {
        for (const tag of currentTags) {
            const chip = document.createElement('span');
            chip.className = 'pp-tag-chip';
            chip.innerHTML = `<span>${escapeHtml(tag)}</span><span class="pp-tag-remove" title="移除标签">×</span>`;
            chip.querySelector('.pp-tag-remove').addEventListener('click', () => {
                removeTagFromPersona(mainId, tag);
            });
            listWrap.appendChild(chip);
        }
    }
}

function renderDetailTagsBox() {
    const descEl = getPersonaDescriptionEl();
    if (!descEl || !descEl.parentNode) return;

    const mainId = getCurrentMainPersonaId();
    const existingBox = document.getElementById('pp-detail-tags-box');

    if (existingBox && isFocusInsidePluginInput(existingBox) && existingBox.dataset.mainId === mainId) {
        const listWrap = existingBox.querySelector('.pp-detail-tags-list');
        if (listWrap) renderDetailTagChipsOnly(listWrap, mainId);
        return;
    }

    let box = existingBox;
    if (!box) {
        box = document.createElement('div');
        box.id = 'pp-detail-tags-box';
        box.className = 'pp-detail-box';
        descEl.parentNode.insertBefore(box, descEl);
    }

    if (!mainId) {
        box.style.display = 'none';
        return;
    }
    box.style.display = 'block';
    box.dataset.mainId = mainId;

    box.innerHTML = `
        <div class="pp-detail-header">
            <span class="pp-detail-title">☆ 人设标签 (${escapeHtml(getPersonaDisplayName(mainId))})</span>
        </div>
        <div class="pp-detail-tags-list"></div>
    `;

    const listWrap = box.querySelector('.pp-detail-tags-list');
    renderDetailTagChipsOnly(listWrap, mainId);
    box.appendChild(createTagCombobox(mainId, false));
}

/**
 * 在三角标 ▼ 里彻底删除这条次设定（从模板库以及所有使用中移除）
 */
function deleteTemplateFromLibrary(templateId) {
    const s = getSettings();
    s.subLibrary = (s.subLibrary || []).filter(t => t.id !== templateId);

    for (const [mId, list] of Object.entries(s.defaultSubMap || {})) {
        s.defaultSubMap[mId] = list.filter(item => item.templateId !== templateId && item.id !== templateId);
    }
    for (const charMap of Object.values(s.charSubMap || {})) {
        for (const [mId, list] of Object.entries(charMap)) {
            charMap[mId] = list.filter(item => item.templateId !== templateId && item.id !== templateId);
        }
    }

    saveSettings();
    refreshSubPersonaPrompt();
}

/**
 * 下面列表里的删除：仅移除当前人设/当前角色的次设定使用，模板依然保留在 ▼ 三角标里
 */
function removeActiveSubUsage(mainId, subId) {
    const current = getActiveSubList(mainId);
    const next = current.filter(item => item.id !== subId);
    setActiveSubList(mainId, next);
    saveSettings();
    refreshSubPersonaPrompt();
}

function renderSubPersonasBox() {
    const descEl = getPersonaDescriptionEl();
    if (!descEl || !descEl.parentNode) return;

    const existingBox = document.getElementById('pp-subpersona-box');
    if (existingBox && isFocusInsidePluginInput(existingBox)) {
        return;
    }

    const mainId = getCurrentMainPersonaId();
    let box = existingBox;
    if (!box) {
        box = document.createElement('div');
        box.id = 'pp-subpersona-box';
        box.className = 'pp-detail-box';
        descEl.parentNode.insertBefore(box, descEl.nextSibling);
    }

    if (!mainId) {
        box.style.display = 'none';
        return;
    }
    box.style.display = 'block';

    const s = getSettings();
    const charCtx = getCurrentCharContext();

    box.innerHTML = `
        <div class="pp-detail-header">
            <div>
                <div class="pp-detail-title">✧ 次设定补充 (${escapeHtml(getPersonaDisplayName(mainId))})</div>
                <div style="font-size:11px;opacity:0.7;margin-top:2px;">${charCtx.avatar ? `当前角色：${escapeHtml(charCtx.name || charCtx.avatar)}（已自动绑定到该角色）` : '未进入角色对话（当前为默认配置）'}</div>
            </div>
            <button type="button" class="pp-btn pp-btn-primary" id="pp-add-sub-btn">+ 新增次设定</button>
        </div>

        <div class="pp-sub-form" id="pp-sub-form">
            <div class="pp-combobox-wrap">
                <div class="pp-combobox-row">
                    <input type="text" id="pp-sub-name-input" class="pp-combobox-input" placeholder="次设定名称，或点▼选择已有" />
                    <span class="pp-combobox-arrow" id="pp-sub-template-arrow" title="从写过的次设定中选择或彻底删除">▼</span>
                </div>
                <div class="pp-dropdown-menu" id="pp-sub-template-menu"></div>
            </div>
            <textarea id="pp-sub-content-input" class="pp-sub-textarea" placeholder="写下补充设定（不会修改主人设本身）..."></textarea>
            <div class="pp-sub-form-actions">
                <button type="button" class="pp-btn" id="pp-sub-cancel-btn">取消</button>
                <button type="button" class="pp-btn pp-btn-primary" id="pp-sub-save-btn">保存次设定</button>
            </div>
        </div>

        <div class="pp-sub-list" id="pp-sub-list"></div>
    `;

    const formEl = box.querySelector('#pp-sub-form');
    const nameInput = box.querySelector('#pp-sub-name-input');
    const contentInput = box.querySelector('#pp-sub-content-input');
    const templateArrow = box.querySelector('#pp-sub-template-arrow');
    const templateMenu = box.querySelector('#pp-sub-template-menu');

    box.querySelector('#pp-add-sub-btn').addEventListener('click', () => {
        editingSubId = null;
        selectedTemplateId = null;
        nameInput.value = '';
        contentInput.value = '';
        formEl.classList.toggle('open');
        if (formEl.classList.contains('open')) {
            nameInput.focus();
        }
    });

    box.querySelector('#pp-sub-cancel-btn').addEventListener('click', () => {
        editingSubId = null;
        selectedTemplateId = null;
        formEl.classList.remove('open');
    });

    box.querySelector('#pp-sub-save-btn').addEventListener('click', () => {
        const name = nameInput.value.trim();
        const content = contentInput.value.trim();
        if (!name || !content) {
            alert('请填写次设定名称和补充内容');
            return;
        }

        const currentList = [...getActiveSubList(mainId)];

        if (editingSubId) {
            const target = currentList.find(x => x.id === editingSubId);
            if (target) {
                target.name = name;
                target.content = content;
                // 同步更新模板库里的同名/同ID记录，方便下次复用
                if (target.templateId) {
                    const tpl = s.subLibrary.find(t => t.id === target.templateId);
                    if (tpl) {
                        tpl.name = name;
                        tpl.content = content;
                        tpl.updatedAt = Date.now();
                    }
                }
            }
            setActiveSubList(mainId, currentList);
        } else {
            // 如果没有选现成模板，或者选了模板但修改了内容/名字，作为新模板存入 ▼ 模板库
            let tplId = selectedTemplateId;
            const existingTpl = tplId ? s.subLibrary.find(t => t.id === tplId) : null;
            if (!existingTpl || existingTpl.name !== name || existingTpl.content !== content) {
                tplId = generateId('tpl_');
                s.subLibrary.push({
                    id: tplId,
                    name,
                    content,
                    ownerName: getPersonaDisplayName(mainId),
                    updatedAt: Date.now(),
                });
            }

            currentList.push({
                id: generateId('use_'),
                templateId: tplId,
                name,
                content,
            });
            setActiveSubList(mainId, currentList);
        }

        editingSubId = null;
        selectedTemplateId = null;
        saveSettings();
        refreshSubPersonaPrompt();
        isRendering = true;
        try {
            renderSubPersonasBox();
        } finally {
            setTimeout(() => { isRendering = false; }, 50);
        }
    });

    function renderTemplateDropdown() {
        const templates = s.subLibrary || [];
        templateMenu.innerHTML = '';
        if (templates.length === 0) {
            templateMenu.innerHTML = '<div class="pp-dropdown-empty">还没有写过任何次设定</div>';
            return;
        }
        for (const tpl of templates) {
            const item = document.createElement('div');
            item.className = 'pp-dropdown-item';
            item.innerHTML = `
                <span>${escapeHtml(tpl.name)}</span>
                <span class="pp-dropdown-item-actions">
                    <span class="pp-dropdown-item-meta">[${escapeHtml(tpl.ownerName || '模板')}]</span>
                    <span class="pp-dropdown-del" title="彻底删除此条次设定">删除</span>
                </span>
            `;
            item.title = tpl.content;
            item.addEventListener('pointerdown', (e) => e.stopPropagation());
            item.addEventListener('click', (ev) => {
                ev.stopPropagation();
                if (ev.target.classList.contains('pp-dropdown-del')) {
                    deleteTemplateFromLibrary(tpl.id);
                    renderTemplateDropdown();
                    const listWrapEl = box.querySelector('#pp-sub-list');
                    if (listWrapEl) renderSubListItems(listWrapEl, mainId, formEl, nameInput, contentInput);
                    return;
                }
                selectedTemplateId = tpl.id;
                nameInput.value = tpl.name;
                contentInput.value = tpl.content;
                templateMenu.classList.remove('open');
            });
            templateMenu.appendChild(item);
        }
    }

    templateArrow.addEventListener('pointerdown', (e) => e.stopPropagation());
    templateArrow.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = templateMenu.classList.contains('open');
        closeAllDropdowns();
        if (isOpen) return;
        renderTemplateDropdown();
        templateMenu.classList.add('open');
    });

    const listWrap = box.querySelector('#pp-sub-list');
    renderSubListItems(listWrap, mainId, formEl, nameInput, contentInput);
}

function renderSubListItems(listWrap, mainId, formEl, nameInput, contentInput) {
    const activeList = getActiveSubList(mainId);
    listWrap.innerHTML = '';

    if (activeList.length === 0) {
        listWrap.innerHTML = '<div style="font-size:12px;opacity:0.65;">当前未使用任何次设定，点「+ 新增次设定」添加或从 ▼ 选择。</div>';
        return;
    }

    for (const sub of activeList) {
        const itemEl = document.createElement('div');
        itemEl.className = 'pp-sub-item active';
        itemEl.innerHTML = `
            <div class="pp-sub-item-top">
                <span class="pp-sub-item-check">${escapeHtml(sub.name)}</span>
                <div style="display:flex;gap:4px;">
                    <button type="button" class="pp-btn pp-edit-sub">编辑</button>
                    <button type="button" class="pp-btn pp-btn-danger pp-del-sub" title="移出当前使用（仍保留在▼模板库）">取消</button>
                </div>
            </div>
            <div class="pp-sub-item-preview">${escapeHtml(sub.content)}</div>
        `;

        itemEl.querySelector('.pp-edit-sub').addEventListener('click', () => {
            if (!formEl) return;
            editingSubId = sub.id;
            selectedTemplateId = sub.templateId || null;
            nameInput.value = sub.name;
            contentInput.value = sub.content;
            formEl.classList.add('open');
            nameInput.focus();
        });

        itemEl.querySelector('.pp-del-sub').addEventListener('click', () => {
            removeActiveSubUsage(mainId, sub.id);
            isRendering = true;
            try {
                renderSubPersonasBox();
            } finally {
                setTimeout(() => { isRendering = false; }, 50);
            }
        });

        listWrap.appendChild(itemEl);
    }
}

/* =========================================================
 * 对话切换自动跟随酒馆原生人设绑定 & DOM 监听
 * ========================================================= */

function scheduleUIRefresh() {
    if (isFocusInsidePluginInput()) return;
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => {
        if (isFocusInsidePluginInput()) return;
        isRendering = true;
        try {
            renderFilterBar();
            renderCardsTags();
            renderDetailTagsBox();
            renderSubPersonasBox();
        } finally {
            setTimeout(() => { isRendering = false; }, 50);
        }
    }, 80);
}

jQuery(async () => {
    console.log('[PersonaPlus] 插件已加载');
    getSettings();

    document.addEventListener('click', (e) => {
        if (!e.target.closest('.pp-combobox-wrap')) {
            closeAllDropdowns();
        }
    });

    const observer = new MutationObserver((mutations) => {
        if (isRendering || isFocusInsidePluginInput()) return;
        const container = getPersonaListContainer();
        if (!container) return;
        const touched = mutations.some(m => {
            if (m.target?.closest?.('.pp-detail-box, .pp-card-tags-wrap, .pp-tag-filter-bar, .pp-filter-empty-hint')) return false;
            return container.contains(m.target) || m.target === container || m.target.id === 'persona-management-block';
        });
        if (touched) {
            scheduleUIRefresh();
        }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    document.addEventListener('click', (e) => {
        if (e.target.closest('.pp-card-tags-wrap, .pp-detail-box, .pp-tag-filter-bar, .pp-filter-empty-hint')) return;

        const card = e.target.closest('#user_avatar_block > .avatar-container, #user_persona_list > .persona_management_item, #persona-management-button');
        if (card) {
            setTimeout(() => {
                refreshSubPersonaPrompt();
                scheduleUIRefresh();
            }, 100);
        }
    });

    eventSource.on(event_types.CHAT_CHANGED, () => {
        setTimeout(() => {
            refreshSubPersonaPrompt();
            scheduleUIRefresh();
        }, 150);
    });

    eventSource.on(event_types.GENERATION_STARTED, () => {
        refreshSubPersonaPrompt();
    });

    scheduleUIRefresh();
    refreshSubPersonaPrompt();
});
