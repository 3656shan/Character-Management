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
    subPersonas: {},    // { [avatarId]: Array<{ id: string, name: string, content: string, updatedAt: number }> }
    activeSubs: {},     // { [avatarId]: string[] }
    charLocks: {},      // { [charAvatar]: { mainPersona: string, subIds: string[] } }
    chatLocks: {},      // { [chatId]: { mainPersona: string, subIds: string[] } }
    activeFilterTags: [], // string[] | ['__UNTAGGED__']
};

let isSwitchingPersona = false;
let isRendering = false;
let editingSubId = null;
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
    return s;
}

function saveSettings() {
    saveSettingsDebounced();
}

function generateId() {
    return 'sub_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function isFocusInsidePluginInput() {
    const active = document.activeElement;
    if (!active) return false;
    const isInput = active.tagName === 'INPUT' || active.tagName === 'TEXTAREA';
    if (!isInput) return false;
    return Boolean(active.closest('.pp-detail-box, .pp-card-tags-wrap, .pp-tag-filter-bar'));
}

/* =========================================================
 * DOM 选择器兼容层 (适配 SillyTavern 1.18 ~ 1.19+)
 * ========================================================= */

function getPersonaListContainer() {
    return document.getElementById('user_avatar_block')
        || document.getElementById('user_persona_list');
}

function getPersonaCardElements() {
    const container = getPersonaListContainer();
    if (!container) return [];
    return Array.from(container.querySelectorAll('.avatar-container, .persona_management_item, [imgfile], [data-avatar-id]'));
}

function getCardAvatarId(card) {
    if (!card) return '';
    return card.getAttribute('imgfile')
        || card.getAttribute('data-avatar-id')
        || card.dataset?.avatarId
        || '';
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
        const selected = container.querySelector('.avatar-container.selected, .persona_management_item.selected, .selected[imgfile], .selected[data-avatar-id]');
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

function getCurrentCharAvatar() {
    const ctx = getContext();
    if (ctx?.characterId !== undefined && ctx?.characters?.[ctx.characterId]) {
        return ctx.characters[ctx.characterId].avatar || '';
    }
    return '';
}

function getCurrentChatIdSafe() {
    const ctx = getContext();
    return ctx?.chatId || '';
}

function switchMainPersona(avatarId) {
    if (!avatarId) return false;
    const currentId = getCurrentMainPersonaId();
    if (currentId === avatarId) return true;

    const cards = getPersonaCardElements();
    for (const el of cards) {
        if (getCardAvatarId(el) === avatarId) {
            isSwitchingPersona = true;
            el.click();
            setTimeout(() => { isSwitchingPersona = false; }, 150);
            return true;
        }
    }
    return false;
}

function refreshSubPersonaPrompt() {
    const s = getSettings();
    const mainId = getCurrentMainPersonaId();
    if (!mainId) {
        setExtensionPrompt(PROMPT_KEY, '', extension_prompt_types.IN_PROMPT, 0);
        return;
    }

    const activeIds = s.activeSubs[mainId] || [];
    const list = s.subPersonas[mainId] || [];
    const activeTexts = list
        .filter(item => activeIds.includes(item.id) && item.content?.trim())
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

function createTagCombobox(avatarId, isCompact = false) {
    const wrap = document.createElement('div');
    wrap.className = `pp-combobox-wrap ${isCompact ? 'pp-compact' : ''}`;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'pp-combobox-input';
    input.placeholder = '输入标签按回车，或点▼选择';
    input.setAttribute('enterkeyhint', 'done');

    const arrow = document.createElement('span');
    arrow.className = 'pp-combobox-arrow';
    arrow.textContent = '▼';
    arrow.title = '选择已有标签';

    const menu = document.createElement('div');
    menu.className = 'pp-dropdown-menu';

    function renderDropdown() {
        const s = getSettings();
        const existing = s.tags[avatarId] || [];
        const available = s.globalTags.filter(t => !existing.includes(t));
        menu.innerHTML = '';

        if (available.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'pp-dropdown-empty';
            empty.textContent = s.globalTags.length === 0 ? '暂无历史标签，请直接输入回车' : '所有已有标签均已添加';
            menu.appendChild(empty);
            return;
        }

        for (const tag of available) {
            const item = document.createElement('div');
            item.className = 'pp-dropdown-item';
            item.innerHTML = `<span>${escapeHtml(tag)}</span><span class="pp-dropdown-item-meta">+ 添加</span>`;
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                addTagToPersona(avatarId, tag);
                menu.classList.remove('open');
            });
            menu.appendChild(item);
        }
    }

    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('pointerdown', (e) => e.stopPropagation());

    function handleEnterSubmit(e) {
        if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            if (addTagToPersona(avatarId, input.value)) {
                input.value = '';
            }
            // 确保焦点留在当前输入框，不跳到下面的人设框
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

    arrow.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = menu.classList.contains('open');
        closeAllDropdowns();
        if (!isOpen) {
            renderDropdown();
            menu.classList.add('open');
        }
    });

    wrap.appendChild(input);
    wrap.appendChild(arrow);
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
    const active = s.activeFilterTags || [];

    bar.innerHTML = '<span class="pp-filter-label">标签筛选:</span>';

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

    for (const tag of s.globalTags) {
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

    items.forEach(card => {
        const avatarId = getCardAvatarId(card);
        if (!avatarId || active.length === 0) {
            card.classList.remove('pp-card-hidden-by-filter');
            return;
        }
        const cardTags = s.tags[avatarId] || [];
        if (active.includes('__UNTAGGED__')) {
            card.classList.toggle('pp-card-hidden-by-filter', cardTags.length > 0);
            return;
        }
        const matched = active.every(t => cardTags.includes(t));
        card.classList.toggle('pp-card-hidden-by-filter', !matched);
    });
}

function renderCardTagChipsInto(wrap, avatarId, onReRender) {
    const s = getSettings();
    const wasInputOpen = wrap.dataset.inputOpen === 'true';

    // 如果当前输入框正在聚焦，只更新前面的胶囊列表而不销毁输入框
    const activeInWrap = document.activeElement && wrap.contains(document.activeElement);
    let chipsContainer = wrap.querySelector('.pp-card-chips-inner');
    if (activeInWrap && chipsContainer) {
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

    wrap.innerHTML = '';
    chipsContainer = document.createElement('span');
    chipsContainer.className = 'pp-card-chips-inner';
    chipsContainer.style.cssText = 'display:inline-flex;flex-wrap:wrap;gap:5px;align-items:center;';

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
    wrap.appendChild(chipsContainer);

    const addBtn = document.createElement('span');
    addBtn.className = 'pp-card-add-tag-btn';
    addBtn.textContent = wasInputOpen ? '−' : '+';
    addBtn.title = '在此人设添加标签';
    addBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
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

        let wrap = card.querySelector('.pp-card-tags-wrap');
        if (!wrap) {
            wrap = document.createElement('div');
            wrap.className = 'pp-card-tags-wrap';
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
 * 详情页渲染：标签管理 + 次设定管理与绑定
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

    // 如果当前输入框正在聚焦且主人设没变，仅局部刷新标签胶囊，保留输入框焦点
    if (existingBox && document.activeElement && existingBox.contains(document.activeElement)) {
        if (existingBox.dataset.mainId === mainId) {
            const listWrap = existingBox.querySelector('.pp-detail-tags-list');
            if (listWrap) renderDetailTagChipsOnly(listWrap, mainId);
            return;
        }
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

function getAllSubPersonaTemplates() {
    const s = getSettings();
    const templates = [];
    for (const [ownerId, list] of Object.entries(s.subPersonas || {})) {
        const ownerName = getPersonaDisplayName(ownerId);
        for (const sub of list) {
            templates.push({
                ownerId,
                ownerName,
                id: sub.id,
                name: sub.name,
                content: sub.content,
            });
        }
    }
    return templates;
}

function renderSubPersonasBox() {
    const descEl = getPersonaDescriptionEl();
    if (!descEl || !descEl.parentNode) return;

    const existingBox = document.getElementById('pp-subpersona-box');
    if (existingBox && document.activeElement && existingBox.contains(document.activeElement)) {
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
    const subList = s.subPersonas[mainId] || [];
    const activeIds = s.activeSubs[mainId] || [];
    const charAvatar = getCurrentCharAvatar();
    const chatId = getCurrentChatIdSafe();
    const charLock = charAvatar ? s.charLocks[charAvatar] : null;
    const chatLock = chatId ? s.chatLocks[chatId] : null;

    box.innerHTML = `
        <div class="pp-detail-header">
            <span class="pp-detail-title">✧ 次设定补充 (${escapeHtml(getPersonaDisplayName(mainId))})</span>
            <button type="button" class="pp-btn pp-btn-primary" id="pp-add-sub-btn">+ 新增次设定</button>
        </div>

        <div class="pp-sub-form" id="pp-sub-form">
            <div class="pp-combobox-wrap">
                <input type="text" id="pp-sub-name-input" class="pp-combobox-input" placeholder="次设定名称，或点▼复用已有次设定" />
                <span class="pp-combobox-arrow" id="pp-sub-template-arrow" title="从写过的次设定中选择填充">▼</span>
                <div class="pp-dropdown-menu" id="pp-sub-template-menu"></div>
            </div>
            <textarea id="pp-sub-content-input" class="pp-sub-textarea" placeholder="写下针对特定角色或剧情的次设定补充（不会修改主人设本身）..."></textarea>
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
        nameInput.value = '';
        contentInput.value = '';
        formEl.classList.toggle('open');
        if (formEl.classList.contains('open')) {
            nameInput.focus();
        }
    });

    box.querySelector('#pp-sub-cancel-btn').addEventListener('click', () => {
        editingSubId = null;
        formEl.classList.remove('open');
    });

    box.querySelector('#pp-sub-save-btn').addEventListener('click', () => {
        const name = nameInput.value.trim();
        const content = contentInput.value.trim();
        if (!name || !content) {
            alert('请填写次设定名称和补充内容');
            return;
        }
        if (!s.subPersonas[mainId]) s.subPersonas[mainId] = [];

        if (editingSubId) {
            const target = s.subPersonas[mainId].find(x => x.id === editingSubId);
            if (target) {
                target.name = name;
                target.content = content;
                target.updatedAt = Date.now();
            }
        } else {
            const newId = generateId();
            s.subPersonas[mainId].push({
                id: newId,
                name,
                content,
                updatedAt: Date.now(),
            });
            if (!s.activeSubs[mainId]) s.activeSubs[mainId] = [];
            s.activeSubs[mainId].push(newId);
        }

        editingSubId = null;
        saveSettings();
        refreshSubPersonaPrompt();
        isRendering = true;
        try {
            renderSubPersonasBox();
        } finally {
            setTimeout(() => { isRendering = false; }, 50);
        }
    });

    templateArrow.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = templateMenu.classList.contains('open');
        closeAllDropdowns();
        if (isOpen) return;

        const templates = getAllSubPersonaTemplates();
        templateMenu.innerHTML = '';
        if (templates.length === 0) {
            templateMenu.innerHTML = '<div class="pp-dropdown-empty">还没有写过任何次设定</div>';
        } else {
            for (const tpl of templates) {
                const item = document.createElement('div');
                item.className = 'pp-dropdown-item';
                item.innerHTML = `
                    <span>${escapeHtml(tpl.name)}</span>
                    <span class="pp-dropdown-item-meta">[${escapeHtml(tpl.ownerName)}]</span>
                `;
                item.title = tpl.content;
                item.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    nameInput.value = tpl.name;
                    contentInput.value = tpl.content;
                    templateMenu.classList.remove('open');
                });
                templateMenu.appendChild(item);
            }
        }
        templateMenu.classList.add('open');
    });

    const listWrap = box.querySelector('#pp-sub-list');
    if (subList.length === 0) {
        listWrap.innerHTML = '<div style="font-size:12px;opacity:0.65;">当前主人设还没有次设定，点击右上角「+ 新增次设定」添加。</div>';
        return;
    }

    for (const sub of subList) {
        const isActive = activeIds.includes(sub.id);
        const isCharLocked = charLock?.mainPersona === mainId && charLock?.subIds?.includes(sub.id);
        const isChatLocked = chatLock?.mainPersona === mainId && chatLock?.subIds?.includes(sub.id);

        const itemEl = document.createElement('div');
        itemEl.className = `pp-sub-item ${isActive ? 'active' : ''}`;
        itemEl.innerHTML = `
            <div class="pp-sub-item-top">
                <label class="pp-sub-item-check">
                    <input type="checkbox" ${isActive ? 'checked' : ''} />
                    <span>${escapeHtml(sub.name)}</span>
                </label>
                <div style="display:flex;gap:4px;">
                    <button type="button" class="pp-btn pp-edit-sub">编辑</button>
                    <button type="button" class="pp-btn pp-del-sub">删除</button>
                </div>
            </div>
            <div class="pp-sub-item-preview">${escapeHtml(sub.content)}</div>
            <div class="pp-sub-item-actions">
                ${charAvatar ? `<button type="button" class="pp-btn pp-lock-char ${isCharLocked ? 'pp-btn-locked' : ''}">${isCharLocked ? '🔒 已绑当前角色' : '🔒 绑当前角色(含主设)'}</button>` : ''}
                ${chatId ? `<button type="button" class="pp-btn pp-lock-chat ${isChatLocked ? 'pp-btn-locked' : ''}">${isChatLocked ? '💬 已绑当前聊天' : '💬 绑当前聊天(含主设)'}</button>` : ''}
            </div>
        `;

        itemEl.querySelector('input[type="checkbox"]').addEventListener('change', (e) => {
            if (!s.activeSubs[mainId]) s.activeSubs[mainId] = [];
            if (e.target.checked) {
                if (!s.activeSubs[mainId].includes(sub.id)) s.activeSubs[mainId].push(sub.id);
            } else {
                s.activeSubs[mainId] = s.activeSubs[mainId].filter(id => id !== sub.id);
            }
            saveSettings();
            refreshSubPersonaPrompt();
            renderSubPersonasBox();
        });

        itemEl.querySelector('.pp-edit-sub').addEventListener('click', () => {
            editingSubId = sub.id;
            nameInput.value = sub.name;
            contentInput.value = sub.content;
            formEl.classList.add('open');
            nameInput.focus();
        });

        itemEl.querySelector('.pp-del-sub').addEventListener('click', () => {
            s.subPersonas[mainId] = (s.subPersonas[mainId] || []).filter(x => x.id !== sub.id);
            s.activeSubs[mainId] = (s.activeSubs[mainId] || []).filter(id => id !== sub.id);
            for (const [k, v] of Object.entries(s.charLocks)) {
                if (v.mainPersona === mainId) {
                    v.subIds = v.subIds.filter(id => id !== sub.id);
                    if (v.subIds.length === 0) delete s.charLocks[k];
                }
            }
            for (const [k, v] of Object.entries(s.chatLocks)) {
                if (v.mainPersona === mainId) {
                    v.subIds = v.subIds.filter(id => id !== sub.id);
                    if (v.subIds.length === 0) delete s.chatLocks[k];
                }
            }
            saveSettings();
            refreshSubPersonaPrompt();
            renderSubPersonasBox();
        });

        const lockCharBtn = itemEl.querySelector('.pp-lock-char');
        if (lockCharBtn && charAvatar) {
            lockCharBtn.addEventListener('click', () => {
                if (isCharLocked) {
                    const nextSubs = charLock.subIds.filter(id => id !== sub.id);
                    if (nextSubs.length === 0) delete s.charLocks[charAvatar];
                    else s.charLocks[charAvatar].subIds = nextSubs;
                } else {
                    const prev = s.charLocks[charAvatar];
                    const nextSubs = prev?.mainPersona === mainId
                        ? Array.from(new Set([...prev.subIds, sub.id]))
                        : [sub.id];
                    s.charLocks[charAvatar] = { mainPersona: mainId, subIds: nextSubs };
                    if (!s.activeSubs[mainId]) s.activeSubs[mainId] = [];
                    if (!s.activeSubs[mainId].includes(sub.id)) s.activeSubs[mainId].push(sub.id);
                }
                saveSettings();
                refreshSubPersonaPrompt();
                renderSubPersonasBox();
            });
        }

        const lockChatBtn = itemEl.querySelector('.pp-lock-chat');
        if (lockChatBtn && chatId) {
            lockChatBtn.addEventListener('click', () => {
                if (isChatLocked) {
                    const nextSubs = chatLock.subIds.filter(id => id !== sub.id);
                    if (nextSubs.length === 0) delete s.chatLocks[chatId];
                    else s.chatLocks[chatId].subIds = nextSubs;
                } else {
                    const prev = s.chatLocks[chatId];
                    const nextSubs = prev?.mainPersona === mainId
                        ? Array.from(new Set([...prev.subIds, sub.id]))
                        : [sub.id];
                    s.chatLocks[chatId] = { mainPersona: mainId, subIds: nextSubs };
                    if (!s.activeSubs[mainId]) s.activeSubs[mainId] = [];
                    if (!s.activeSubs[mainId].includes(sub.id)) s.activeSubs[mainId].push(sub.id);
                }
                saveSettings();
                refreshSubPersonaPrompt();
                renderSubPersonasBox();
            });
        }

        listWrap.appendChild(itemEl);
    }
}

/* =========================================================
 * 对话切换自动恢复 & DOM 监听
 * ========================================================= */

function applyLockOnChatChange() {
    const s = getSettings();
    const chatId = getCurrentChatIdSafe();
    const charAvatar = getCurrentCharAvatar();

    const lock = (chatId && s.chatLocks[chatId]) || (charAvatar && s.charLocks[charAvatar]) || null;
    if (lock && lock.mainPersona) {
        switchMainPersona(lock.mainPersona);
        s.activeSubs[lock.mainPersona] = [...(lock.subIds || [])];
        saveSettings();
    }

    setTimeout(() => {
        refreshSubPersonaPrompt();
        scheduleUIRefresh();
    }, 100);
}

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
        if (isSwitchingPersona || isRendering || isFocusInsidePluginInput()) return;
        const container = getPersonaListContainer();
        if (!container) return;
        const touched = mutations.some(m => {
            if (m.target?.closest?.('.pp-detail-box, .pp-card-tags-wrap, .pp-tag-filter-bar')) return false;
            return container.contains(m.target) || m.target === container || m.target.id === 'persona-management-block';
        });
        if (touched) {
            scheduleUIRefresh();
        }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    document.addEventListener('click', (e) => {
        if (e.target.closest('.pp-card-tags-wrap, .pp-detail-box, .pp-tag-filter-bar')) return;

        const card = e.target.closest('#user_avatar_block .avatar-container, #user_persona_list .persona_management_item, #persona-management-button');
        if (card) {
            setTimeout(() => {
                refreshSubPersonaPrompt();
                scheduleUIRefresh();
            }, 100);
        }
    });

    eventSource.on(event_types.CHAT_CHANGED, applyLockOnChatChange);
    eventSource.on(event_types.GENERATION_STARTED, () => {
        refreshSubPersonaPrompt();
    });

    scheduleUIRefresh();
    refreshSubPersonaPrompt();
});
