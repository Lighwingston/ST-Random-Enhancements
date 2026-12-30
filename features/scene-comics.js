/**
 * Scene Comics Feature
 *
 * Turns a reply into a comic page (or one illustration) in the look of the
 * active lorebooks:
 *  1. The chat AI ends each reply with a hidden comic script. It is moved from
 *     the message into message.extra, so it is neither shown nor sent back.
 *  2. Names in the script are matched to "visual cards": short looks extracted
 *     once from the active lorebooks, plus optional reference images.
 *  3. The image button opens a window to review all of it and draw.
 *
 * The image model only ever receives the script, cards, style and references —
 * never the lorebook or the chat. Pure logic lives in ./scene-comics-core.js.
 */

import { extension_settings } from '../../../../extensions.js';
import {
    saveSettingsDebounced, getRequestHeaders, setExtensionPrompt, extension_prompt_types, extension_prompt_roles,
    extractMessageFromData, substituteParams, syncMesToSwipe,
} from '../../../../../script.js';
import { eventSource, event_types } from '../../../../events.js';
import { oai_settings, sendOpenAIRequest } from '../../../../openai.js';
import { power_user } from '../../../../power-user.js';
import { getSortedEntries } from '../../../../world-info.js';
import { saveBase64AsFile, getBase64Async } from '../../../../utils.js';
import * as core from './scene-comics-core.js';

const SETTINGS_KEY = 'enhancements';
const PROMPT_KEY = 'enhancements_scene_comics';
const LOG = '[Enhancements:SceneComics]';
const ROUTE = '/api/backends/chat-completions/generate';
const REF_MAX_SIDE = 1024;

const cfg = () => extension_settings[SETTINGS_KEY]?.sceneComics;
const ctx = () => SillyTavern.getContext();
const el = (tag, className = '', text = '') => $(`<${tag}>`).addClass(className).text(text);
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

// ---------------------------------------------------------------------------
// Hidden script: inject the instruction, collect the result
// ---------------------------------------------------------------------------

function lastSceneBefore(index) {
    const { chat } = ctx();
    for (let i = Math.min(index, chat.length) - 1; i >= 0; i--) {
        if (chat[i]?.extra?.comicScene) return chat[i].extra.comicScene;
    }
    return '';
}

function onGenerationStarted(type) {
    const c = cfg();
    const wanted = c.enabled && c.writeWithReply && !['quiet', 'impersonate'].includes(type);
    const { chat } = ctx();
    const replacing = ['swipe', 'regenerate', 'continue'].includes(type) && chat.length && !chat.at(-1).is_user;
    const value = wanted
        ? core.buildInjection(c.writerPrompt, { ...c, lastScene: lastSceneBefore(chat.length - (replacing ? 1 : 0)) })
        : '';
    setExtensionPrompt(PROMPT_KEY, value, extension_prompt_types.IN_CHAT, 0, false, extension_prompt_roles.SYSTEM);
}

function onMessageReceived(messageId, type) {
    const id = Number(messageId);
    const message = ctx().chat[id];
    if (!message || message.is_user || !cfg().enabled) return;
    const { text, scene } = core.extractScene(message.mes);
    message.extra ??= {};
    if (scene) message.extra.comicScene = scene;
    // A new swipe inherits the previous swipe's extra data.
    else if (type === 'swipe') delete message.extra.comicScene;
    if (text !== message.mes) message.mes = text;
    syncMesToSwipe(id);
}

/** Old comics would otherwise be sent to a vision-capable chat model each turn. */
function generateInterceptor(chat) {
    const c = cfg();
    if (!c || c.showToAi) return;
    chat.forEach((message, i) => {
        const media = message?.extra?.media;
        if (!Array.isArray(media) || !media.some(m => m?.enhancements_comic)) return;
        const extra = { ...message.extra, media: media.filter(m => !m?.enhancements_comic) };
        if (!extra.media.length) delete extra.media;
        chat[i] = { ...message, extra };
    });
}

// ---------------------------------------------------------------------------
// Text model (scripts for old messages, visual cards)
// ---------------------------------------------------------------------------

async function askTextModel(messages, signal) {
    const { mainApi, generateRaw } = ctx();
    if (mainApi !== 'openai') return generateRaw({ prompt: messages });
    // Called directly so avatar, TTS and other chat-only injections stay out.
    const data = await sendOpenAIRequest('quiet', messages, signal);
    const text = extractMessageFromData(data, 'openai');
    if (!text) throw new Error('The text model returned an empty reply.');
    return text;
}

async function writeScene(messageId, signal) {
    const c = cfg();
    const { chat } = ctx();
    const story = chat.slice(Math.max(0, messageId - 5), messageId + 1)
        .filter(m => !m.is_system)
        .map(m => `${m.name}: ${core.extractScene(m.mes).text.replace(/<[^>]+>/g, '').replace(/\[\/?v\d+[^\]]*\]/g, '').slice(-6000)}`);
    const last = story.pop() ?? '';
    const reply = await askTextModel([
        { role: 'system', content: substituteParams(core.fillWriterPrompt(c.writerPrompt, { ...c, lastScene: lastSceneBefore(messageId) })) },
        { role: 'user', content: `Earlier story, for context only:\n${story.join('\n\n') || '(none)'}\n\nThe reply to draw:\n${last}\n\nOutput only the comic script.` },
    ], signal);
    const scene = core.extractScene(reply).scene || reply.replace(/^```\w*\s*|\s*```$/g, '').trim();
    return scene;
}

// ---------------------------------------------------------------------------
// Visual cards
// ---------------------------------------------------------------------------

async function loadLore() {
    const entries = await getSortedEntries() ?? [];
    return { entries, worlds: [...new Set(entries.map(e => e.world).filter(Boolean))] };
}

/** Text to extract a look from, for one name. */
function findSource(lore, name, kind) {
    const { name1, characters, characterId } = ctx();
    if (kind === 'character' && core.norm(name) === core.norm(name1)) {
        return { name: name1, world: '', source: substituteParams(power_user.persona_description ?? '').slice(0, 5000), look: '' };
    }
    const entries = core.findEntries(lore.entries, name, kind);
    if (entries.length) {
        const look = core.directLook(entries);
        return { name: core.entryTitle(entries[0]).name || name, world: entries[0].world ?? '', source: core.visualExcerpt(entries), look };
    }
    const character = characters?.[characterId];
    if (kind === 'character' && character && core.norm(character.name) === core.norm(name)) {
        return { name: character.name, world: '', source: substituteParams(character.description ?? '').slice(0, 5000), look: '' };
    }
    return { name, world: lore.worlds[0] ?? '', source: '', look: '' };
}

/** Fill in looks: straight from lore when it is explicit, otherwise one AI call for all. */
async function describeItems(items, signal) {
    const pending = items.filter(i => !i.look);
    if (!pending.length) return;
    const looks = core.parseCardReply(await askTextModel(core.buildCardMessages(pending), signal));
    pending.forEach((item, i) => { item.look = looks.get(i) ?? ''; });
}

async function resolveCards(scene, signal) {
    const c = cfg();
    const lore = await loadLore();
    const parsed = core.parseScene(scene);
    const wanted = [
        ...parsed.characters.map(name => ({ name, kind: 'character' })),
        ...parsed.locations.map(name => ({ name, kind: 'location' })),
    ];
    const cards = [];
    const missing = [];
    for (const { name, kind } of wanted) {
        let card = core.matchCard(c.cards, name, kind, lore.worlds);
        if (!card) {
            const found = findSource(lore, name, kind);
            card = core.matchCard(c.cards, found.name, kind, lore.worlds);
            if (card) card.aliases = [...new Set([...(card.aliases ?? []), name])];
            else missing.push({ ...found, kind, asked: name });
        }
        if (card && !cards.includes(card)) cards.push(card);
    }
    let error = null;
    try { await describeItems(missing, signal); } catch (e) {
        if (signal.aborted) throw e;
        error = e;
    }
    for (const item of missing) {
        const twin = cards.find(x => x.kind === item.kind && core.norm(x.name) === core.norm(item.name));
        if (twin) { twin.aliases = [...new Set([...twin.aliases, item.asked])]; continue; }
        const card = {
            id: newId(), kind: item.kind, name: item.name, world: item.world, look: item.look, refs: [],
            aliases: core.norm(item.asked) === core.norm(item.name) ? [] : [item.asked],
        };
        cards.push(card);
        // An empty card would never be looked up again.
        if (card.look) c.cards.push(card);
    }
    saveSettingsDebounced();
    return { cards, worlds: lore.worlds, error };
}

function keepCard(card) {
    const c = cfg();
    if (!c.cards.includes(card)) c.cards.push(card);
    saveSettingsDebounced();
}

/** Shrink to a JPEG so several references fit comfortably in one request. */
async function fileToReference(file) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, REF_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.92).split(',')[1];
}

const imageSrc = path => /^(https?:|data:|\/)/.test(path) ? path : `/${path}`;

async function loadReference(path) {
    const response = await fetch(imageSrc(path));
    if (!response.ok) throw new Error(`Reference image is missing: ${path}`);
    return getBase64Async(await response.blob());
}

function cardEditor(card, { signal, include = null, onChange = () => {}, onDelete = null }) {
    const root = el('div', 'enh_sc_card');
    const head = el('div', 'enh_sc_row');
    if (include) {
        $('<input type="checkbox">').prop('checked', include.has(card)).attr('title', 'Use this card in the image')
            .on('change', function () { this.checked ? include.add(card) : include.delete(card); onChange(); }).appendTo(head);
    }
    $('<input type="text" class="text_pole">').val(card.name).attr('aria-label', 'Name')
        .on('change', function () { card.name = this.value.trim() || card.name; keepCard(card); onChange(); }).appendTo(head);
    el('small', 'enh_sc_dim', [card.kind, card.world].filter(Boolean).join(' · ')).appendTo(head);

    const look = $('<textarea class="text_pole" rows="3">').val(card.look).attr({ 'aria-label': `Look of ${card.name}`, placeholder: 'No look found. Describe it here, or add a reference image.' })
        .on('input', function () { card.look = this.value; keepCard(card); onChange(); });

    const refs = el('div', 'enh_sc_row');
    const drawRefs = () => {
        refs.empty();
        for (const path of card.refs) {
            $('<img class="enh_sc_ref" alt="Reference">').attr({ src: imageSrc(path), title: 'Click to remove this reference' }).on('click', () => {
                card.refs = card.refs.filter(p => p !== path);
                keepCard(card); drawRefs(); onChange();
            }).appendTo(refs);
        }
        const input = $('<input type="file" accept="image/*" multiple hidden>').on('change', async function () {
            try {
                for (const file of this.files) {
                    const path = await saveBase64AsFile(await fileToReference(file), 'scene-comics-refs', `${card.id}_${newId()}`, 'jpg');
                    card.refs.push(path);
                }
                keepCard(card);
            } catch (e) { toastr.error(e.message, 'Scene Comics'); }
            drawRefs(); onChange();
        });
        const rebuild = el('div', 'menu_button menu_button_icon', 'Rebuild from lore').on('click', async () => {
            if (rebuild.hasClass('disabled')) return;
            rebuild.addClass('disabled').text('Reading lore…');
            try {
                const item = { ...findSource(await loadLore(), card.name, card.kind), kind: card.kind };
                await describeItems([item], signal);
                if (!item.look) throw new Error('No visible details found.');
                card.look = item.look;
                look.val(card.look);
                keepCard(card); onChange();
            } catch (e) { if (!signal?.aborted) toastr.error(e.message, 'Scene Comics'); }
            rebuild.removeClass('disabled').text('Rebuild from lore');
        });
        refs.append(input, el('div', 'menu_button menu_button_icon', 'Add reference image').on('click', () => input.trigger('click')), rebuild);
        if (onDelete) refs.append(el('div', 'menu_button menu_button_icon', 'Delete').on('click', () => { root.remove(); onDelete(); }));
    };
    drawRefs();
    return root.append(head, look, refs);
}

async function openCardManager() {
    const { Popup, POPUP_TYPE } = ctx();
    const c = cfg();
    const abort = new AbortController();
    const list = el('div');
    const draw = () => {
        const query = core.norm(search.val());
        list.empty();
        const shown = c.cards.filter(x => !query || core.norm(`${x.name} ${x.world} ${(x.aliases ?? []).join(' ')}`).includes(query));
        for (const card of shown.slice(0, 50)) {
            list.append(cardEditor(card, { signal: abort.signal, onDelete: () => { c.cards = c.cards.filter(x => x !== card); saveSettingsDebounced(); } }));
        }
        if (!shown.length) list.append(el('p', 'enh_sc_dim', c.cards.length ? 'No cards match.' : 'No cards yet. They are created the first time a character is drawn.'));
        if (shown.length > 50) list.append(el('p', 'enh_sc_dim', `Showing 50 of ${shown.length}. Search to narrow the list.`));
    };
    const search = $('<input type="search" class="text_pole" placeholder="Search cards">').on('input', draw);
    const add = kind => el('div', 'menu_button menu_button_icon', `New ${kind}`).on('click', () => {
        c.cards.unshift({ id: newId(), kind, name: `New ${kind}`, world: '', look: '', refs: [], aliases: [] });
        search.val(''); saveSettingsDebounced(); draw();
    });
    draw();
    await new Popup(el('div', 'enh_sc').append(el('h3', '', 'Visual cards'), el('div', 'enh_sc_row').append(search, add('character'), add('location')), list),
        POPUP_TYPE.DISPLAY, '', { large: true, wide: true, allowVerticalScrolling: true, leftAlign: true }).show();
    abort.abort();
}

// ---------------------------------------------------------------------------
// Image API
// ---------------------------------------------------------------------------

/** Own URL and key, or the connection the chat already uses. */
function endpoint() {
    const c = cfg();
    if (c.url.trim()) {
        const same = c.url.trim().replace(/\/+$/, '') === String(oai_settings.custom_url ?? '').replace(/\/+$/, '');
        // Without a key, SillyTavern would attach the saved Custom key. Only its own URL may get it.
        if (!c.key.trim() && !same) throw new Error('Set the image API key in Enhancements > Scene Comics.');
        return { url: c.url, key: c.key.trim() };
    }
    if (oai_settings.chat_completion_source === 'custom') return { url: oai_settings.custom_url, key: c.key.trim() };
    if (oai_settings.reverse_proxy) return { url: oai_settings.reverse_proxy, key: c.key.trim() || oai_settings.proxy_password };
    throw new Error('Set the image API URL in Enhancements > Scene Comics.');
}

function authHeaders(key, format) {
    if (!key) return {};
    return { Authorization: `Bearer ${key}`, ...(format === 'gemini' ? { 'x-goog-api-key': key } : {}) };
}

async function sendImageRequest(request, headers, signal) {
    if (cfg().transport !== 'direct') {
        return fetch(ROUTE, {
            method: 'POST', headers: getRequestHeaders(), signal,
            body: JSON.stringify(core.wrapForSillyTavern(request, headers)),
            // Keep the other Enhancements fetch wrappers away from image requests.
            [Symbol.for('enhancements.storyAgent')]: true,
            [Symbol.for('enhancements.rawRequest')]: true,
        });
    }
    if (!headers.Authorization) throw new Error('A direct browser connection needs the API key in Scene Comics settings.');
    let body = JSON.stringify(request.body);
    const sent = { ...headers };
    if (request.multipart) {
        // The classic form of /images/edits, which more proxies accept than JSON.
        body = new FormData();
        for (const [key, value] of Object.entries(request.body)) {
            if (key !== 'images') body.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
        }
        for (const [i, image] of request.body.images.entries()) {
            body.append('image[]', await (await fetch(image.image_url)).blob(), `reference-${i + 1}.jpg`);
        }
    } else sent['Content-Type'] = 'application/json';
    try {
        return await fetch(request.url, { method: 'POST', headers: sent, body, signal });
    } catch (e) {
        if (signal.aborted) throw e;
        throw new Error('The browser could not reach the image API. It may not allow browser requests (CORS); use "Through SillyTavern" instead.');
    }
}

async function drawImage(prompt, refs, aspect, signal) {
    const c = cfg();
    const { url, key } = endpoint();
    const refData = await Promise.all(refs.map(r => loadReference(r.path)));
    const request = core.buildImageRequest({ ...c, url, aspect }, prompt, refData);
    const response = await sendImageRequest(request, authHeaders(key, c.format), signal);
    const text = await response.text();
    const json = core.parseBody(text);
    const image = response.ok && core.extractImage(json);
    if (!image) throw new Error(core.failureReason(response.status, json, text));
    if (image.data) return image;
    try {
        const blob = await (await fetch(image.url, { signal })).blob();
        if (!blob.type.startsWith('image/')) throw new Error('not an image');
        return { data: (await getBase64Async(blob)).split(',')[1], mime: blob.type };
    } catch {
        signal.throwIfAborted();
        return image;
    }
}

async function saveImage(image) {
    if (!image.data) {
        toastr.warning('The API returned a link that could not be downloaded. The image may disappear when the link expires.', 'Scene Comics');
        return image.url;
    }
    const extension = { 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[image.mime] ?? 'png';
    return saveBase64AsFile(image.data, 'scene-comics', `comic_${newId()}`, extension);
}

async function attachImage(message, swipeId, url, title) {
    const { chat, appendMediaToMessage, saveChat } = ctx();
    const id = chat.indexOf(message);
    if (id < 0) {
        toastr.info(`The chat changed while drawing. The image was saved as ${url}`, 'Scene Comics', { timeOut: 15000 });
        return;
    }
    const swiped = message.swipe_id !== swipeId && message.swipe_info?.[swipeId];
    const target = swiped || message;
    target.extra ??= {};
    if (!Array.isArray(target.extra.media)) target.extra.media = [];
    if (!target.extra.media.length) target.extra.media_display ??= 'list';
    target.extra.media.push({ url, type: 'image', title, source: 'generated', enhancements_comic: true });
    target.extra.media_index = target.extra.media.length - 1;
    target.extra.inline_image = true;
    if (!swiped) {
        appendMediaToMessage(message, $(`#chat .mes[mesid="${id}"]`));
        syncMesToSwipe(id);
    }
    await saveChat();
}

// ---------------------------------------------------------------------------
// Prompt window
// ---------------------------------------------------------------------------

async function openIllustrator(messageId) {
    const { chat, Popup, POPUP_TYPE } = ctx();
    const message = chat[messageId];
    if (!message) return;
    const c = cfg();
    const swipeId = message.swipe_id;
    const prep = new AbortController();     // ends with the window
    let drawing = null;                     // survives it: the image is already paid for
    let open = true;
    let cards = [];
    let world = '';
    let promptEdited = false;
    const included = new Set();

    const status = el('div', 'enh_sc_status').attr('role', 'status');
    const say = (text, isError = false) => status.text(text).toggleClass('enh_sc_error', isError);
    const cardList = el('div');
    const area = (rows, label) => $('<textarea class="text_pole">').attr({ rows, 'aria-label': label });
    const sceneBox = area(10, 'Comic script');
    const styleBox = area(3, 'Art style');
    const promptBox = area(12, 'Final prompt');
    const aspectBox = $('<select class="text_pole" aria-label="Aspect ratio">').append(core.ASPECTS.map(a => new Option(a, a))).val(c.aspect);

    const chosen = () => cards.filter(x => included.has(x));
    const currentRefs = () => core.allocateRefs(chosen(), c.maxRefs);
    const refresh = () => {
        if (promptEdited) return;
        promptBox.val(core.buildImagePrompt({
            scene: sceneBox.val(), cards: chosen(), refs: currentRefs(), style: styleBox.val().trim(), layout: c.layout, aspect: aspectBox.val(),
        }));
    };
    const storeScene = () => {
        const swiped = message.swipe_id !== swipeId && message.swipe_info?.[swipeId];
        const target = swiped || message;
        (target.extra ??= {}).comicScene = sceneBox.val().trim();
        const id = ctx().chat.indexOf(message);
        if (id >= 0 && !swiped) syncMesToSwipe(id);
        if (id >= 0) ctx().saveChat();
    };

    const buttons = {};
    const setBusy = busy => {
        for (const key of ['draw', 'rewrite', 'find']) buttons[key].toggleClass('disabled', busy);
        buttons.stop.toggle(!!drawing);
    };
    const task = async fn => {
        if (buttons.draw.hasClass('disabled')) return;
        setBusy(true);
        try { await fn(); } catch (e) {
            if (!prep.signal.aborted) { console.error(LOG, e); say(e.message || String(e), true); }
        }
        setBusy(false);
    };

    const findCards = async () => {
        say('Matching characters with your lorebooks…');
        const result = await resolveCards(sceneBox.val(), prep.signal);
        cards = result.cards;
        included.clear();
        cards.forEach(x => included.add(x));
        cardList.empty().append(cards.map(card => cardEditor(card, { signal: prep.signal, include: included, onChange: refresh })));
        if (!cards.length) cardList.append(el('p', 'enh_sc_dim', 'No "Character:" or "Location:" lines in the script.'));
        const nextWorld = core.mainWorld(cards, result.worlds);
        if (nextWorld !== world || !styleBox.val()) {
            world = nextWorld;
            styleBox.val(c.styles[world] ?? core.defaultStyle(world));
        }
        refresh();
        const empty = cards.filter(x => !x.look && !x.refs.length).map(x => x.name);
        if (result.error) say(`Could not write new cards: ${result.error.message}`, true);
        else say(empty.length ? `No look found for ${empty.join(', ')}. Describe them or add a reference image.` : 'Ready. Check the script and cards, then draw.', empty.length > 0);
    };
    const rewrite = async () => {
        say('Writing the comic script…');
        sceneBox.val(await writeScene(messageId, prep.signal));
        prep.signal.throwIfAborted();
        storeScene();
        await findCards();
    };
    const draw = async () => {
        const prompt = promptBox.val().trim();
        if (!prompt) throw new Error('The prompt is empty.');
        drawing = new AbortController();
        setBusy(true);
        const started = Date.now();
        const tick = setInterval(() => say(`Drawing… ${Math.round((Date.now() - started) / 1000)} s. You can close this window; the image will be added to the message.`), 1000);
        const signal = AbortSignal.any([drawing.signal, AbortSignal.timeout(c.timeoutSeconds * 1000)]);
        try {
            const url = await saveImage(await drawImage(prompt, currentRefs(), aspectBox.val(), signal));
            await attachImage(message, swipeId, url, `Comic: ${chosen().map(x => x.name).join(', ')}`);
            if (open) popup.completeAffirmative(); else toastr.success('The comic is ready.', 'Scene Comics');
        } catch (e) {
            const reason = drawing.signal.aborted ? 'Stopped.' : signal.aborted ? `No image after ${c.timeoutSeconds} seconds.` : e.message;
            console.error(LOG, e);
            if (open) say(reason, true); else toastr.error(reason, 'Scene Comics');
        } finally {
            clearInterval(tick);
            drawing = null;
        }
    };

    buttons.rewrite = el('div', 'menu_button menu_button_icon', 'Rewrite script').on('click', () => task(rewrite));
    buttons.find = el('div', 'menu_button menu_button_icon', 'Match cards again').on('click', () => task(findCards));
    buttons.draw = el('div', 'menu_button menu_button_icon enh_sc_primary', 'Draw').on('click', () => task(draw));
    buttons.stop = el('div', 'menu_button menu_button_icon', 'Stop').hide().on('click', () => drawing?.abort());
    const auto = el('div', 'menu_button menu_button_icon', 'Undo my prompt edits').hide().on('click', () => { promptEdited = false; auto.hide(); refresh(); });

    sceneBox.on('input', refresh).on('change', storeScene);
    styleBox.on('input', refresh).on('change', () => {
        const value = styleBox.val().trim();
        if (value) c.styles[world] = value; else delete c.styles[world];
        saveSettingsDebounced();
    });
    aspectBox.on('change', () => { c.aspect = aspectBox.val(); saveSettingsDebounced(); refresh(); });
    promptBox.on('input', () => { promptEdited = true; auto.show(); });

    const content = el('div', 'enh_sc').append(
        el('h3', '', c.layout === 'single' ? 'Draw this scene' : 'Draw this scene as a comic'),
        el('b', '', 'Script'), sceneBox, el('div', 'enh_sc_row').append(buttons.rewrite, buttons.find),
        el('b', '', 'Characters and places'), cardList,
        el('b', '', 'Art style (saved for this lorebook)'), styleBox,
        $('<details>').append(el('summary', '', 'Final prompt'), promptBox, auto),
        el('div', 'enh_sc_footer').append(status, el('div', 'enh_sc_row').append(el('span', '', 'Aspect ratio'), aspectBox, buttons.draw, buttons.stop)),
    );
    const popup = new Popup(content, POPUP_TYPE.DISPLAY, '', { large: true, wide: true, allowVerticalScrolling: true, leftAlign: true });
    const closed = popup.show();
    sceneBox.val(message.extra?.comicScene || core.extractScene(message.mes).scene);
    task(sceneBox.val() ? findCards : rewrite);
    await closed;
    open = false;
    prep.abort();
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const settingsHtml = `
<style>
.enh_sc textarea { width: 100%; }
.enh_sc_row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 4px 0; }
.enh_sc_row .text_pole { flex: 1 1 120px; width: auto; margin: 0; }
.enh_sc_row .menu_button { width: auto; margin: 0; white-space: nowrap; }
.enh_sc_card { border: 1px solid var(--SmartThemeBorderColor); border-radius: 8px; padding: 8px; margin: 6px 0; }
.enh_sc_ref { height: 64px; border-radius: 4px; cursor: pointer; }
.enh_sc_dim { opacity: 0.7; }
.enh_sc_status { min-height: 1.4em; overflow-wrap: anywhere; }
.enh_sc_error { color: var(--fullred, #e66); }
.enh_sc_footer { position: sticky; bottom: 0; padding: 6px 0; background: var(--SmartThemeBlurTintColor); }
.enh_sc_primary { font-weight: bold; }
.enh_sc_button { display: none; }
body.enh_sc_on .enh_sc_button { display: flex; }
</style>
<hr>
<h4>Scene Comics</h4>
<div id="enh_sc_settings" class="enh_sc">
    <label class="checkbox_label"><input type="checkbox" data-sc="enabled"><span>Add a "Draw this scene" button to messages</span></label>
    <label>API format
        <select class="text_pole" data-sc="format">
            <option value="chat">Chat completions (Gemini and others through a proxy)</option>
            <option value="openai">OpenAI images (GPT Image)</option>
            <option value="gemini">Gemini native (generateContent)</option>
        </select>
    </label>
    <label>Image API URL <input type="text" class="text_pole" data-sc="url" placeholder="https://proxy.example/v1 (empty: use the chat connection)"></label>
    <label>API key <input type="password" class="text_pole" data-sc="key" autocomplete="off" placeholder="Empty: use the key of the chat connection"></label>
    <small>This key is stored as plain text in SillyTavern's settings.json.</small>
    <label>Image model</label>
    <div class="enh_sc_row">
        <input type="text" class="text_pole" data-sc="model" list="enh_sc_models" placeholder="Model name from your proxy">
        <datalist id="enh_sc_models"></datalist>
        <div id="enh_sc_load_models" class="menu_button menu_button_icon">Load models</div>
    </div>
    <label>Connection
        <select class="text_pole" data-sc="transport">
            <option value="st">Through SillyTavern (recommended)</option>
            <option value="direct">Direct from browser (the API must allow it)</option>
        </select>
    </label>
    <label>Picture
        <select class="text_pole" data-sc="layout">
            <option value="comic">Comic page</option>
            <option value="single">One illustration</option>
        </select>
    </label>
    <label>Panels per page <input type="text" class="text_pole" data-sc="panels"></label>
    <label class="checkbox_label"><input type="checkbox" data-sc="writeWithReply"><span>AI writes a hidden comic script with every reply</span></label>
    <small>Adds a few hundred output tokens per reply. When off, the script is written after you press the button.</small>
    <label class="checkbox_label"><input type="checkbox" data-sc="showToAi"><span>Let the chat AI see finished comics (costs image tokens every turn)</span></label>
    <div class="enh_sc_row"><div id="enh_sc_cards" class="menu_button menu_button_icon">Manage visual cards</div></div>
    <details>
        <summary>Script prompt</summary>
        <textarea class="text_pole" rows="14" data-sc="writerPrompt"></textarea>
        <small>Placeholders: {{panels}}, {{last_scene}}, {{user}}. Keep the "Character:" and "Location:" line formats: they connect the script to your cards. The hidden wrapper is added automatically.</small>
        <div class="enh_sc_row"><div id="enh_sc_reset_prompt" class="menu_button menu_button_icon">Restore default</div></div>
    </details>
    <details>
        <summary>Advanced</summary>
        <label>Reference images per request <input type="number" class="text_pole" min="0" max="16" data-sc="maxRefs"></label>
        <label>Timeout, seconds <input type="number" class="text_pole" min="30" max="1200" data-sc="timeoutSeconds"></label>
        <label>Extra request parameters (JSON) <textarea class="text_pole" rows="2" data-sc="extraParams" placeholder='{"quality": "high"}'></textarea></label>
    </details>
</div>`;

async function loadModels() {
    try {
        const { url, key } = endpoint();
        const base = cfg().format === 'gemini' && !/\/v1/.test(url) ? `${url.replace(/\/+$/, '')}/v1beta` : url;
        const response = await fetch('/api/backends/chat-completions/status', {
            method: 'POST', headers: getRequestHeaders(),
            body: JSON.stringify({ chat_completion_source: 'custom', custom_url: base, custom_include_headers: JSON.stringify(authHeaders(key, cfg().format)) }),
        });
        const json = await response.json();
        const ids = (json.data ?? json.models ?? []).map(m => m.id ?? m.name?.replace(/^models\//, '')).filter(Boolean);
        if (!ids.length) throw new Error('The API returned no model list. Type the model name instead.');
        const image = ids.filter(id => /image|banana|flux|seedream|dall|imagen/i.test(id));
        $('#enh_sc_models').empty().append((image.length ? image : ids).map(id => new Option(id, id)));
        toastr.success(`${image.length || ids.length} models loaded. Click the model field to choose.`, 'Scene Comics');
    } catch (e) { toastr.error(e.message, 'Scene Comics'); }
}

function bindSettings() {
    const c = cfg();
    const apply = () => $('body').toggleClass('enh_sc_on', c.enabled);
    $('#enh_sc_settings [data-sc]').each(function () {
        const key = this.dataset.sc;
        if (this.type === 'checkbox') this.checked = !!c[key]; else this.value = c[key];
        $(this).on(this.tagName === 'TEXTAREA' || this.type === 'text' || this.type === 'password' ? 'input' : 'change', () => {
            if (this.type === 'checkbox') c[key] = this.checked;
            else if (this.type === 'number') {
                const n = Math.round(Number(this.value));
                c[key] = Number.isFinite(n) ? Math.min(Number(this.max), Math.max(Number(this.min), n)) : core.DEFAULT_SETTINGS[key];
                this.value = c[key];
            } else c[key] = this.value;
            apply();
            saveSettingsDebounced();
        });
    });
    apply();
    $('#enh_sc_load_models').on('click', loadModels);
    $('#enh_sc_cards').on('click', openCardManager);
    $('#enh_sc_reset_prompt').on('click', () => $('[data-sc="writerPrompt"]').val(core.DEFAULT_WRITER_PROMPT).trigger('input'));
}

/**
 * @param {JQuery} contentContainer  The .inline-drawer-content element to append settings into
 */
export function init(contentContainer) {
    const bucket = extension_settings[SETTINGS_KEY];
    bucket.sceneComics = { ...structuredClone(core.DEFAULT_SETTINGS), ...bucket.sceneComics };

    contentContainer.append(settingsHtml);
    bindSettings();

    const button = '<div title="Draw this scene" class="mes_button enh_sc_button fa-solid fa-images"></div>';
    $('#message_template .extraMesButtonsHint, #chat .extraMesButtonsHint').before(button);
    $(document).on('click', '.enh_sc_button', function () {
        openIllustrator(Number($(this).closest('.mes').attr('mesid')));
    });

    eventSource.on(event_types.GENERATION_STARTED, onGenerationStarted);
    // First, so Enhanced TTS and other listeners see the reply without the script.
    (eventSource.makeFirst ?? eventSource.on).call(eventSource, event_types.MESSAGE_RECEIVED, onMessageReceived);
    globalThis.enhancementsGenerateInterceptor = generateInterceptor;

    console.log(`${LOG} Feature initialized`);
}
