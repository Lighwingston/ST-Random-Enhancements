/**
 * SillyTavern Enhancements Extension — Base Script
 *
 * Lightweight orchestrator that:
 *  1. Mounts the shared settings drawer shell
 *  2. Ensures the shared extension_settings bucket exists
 *  3. Dynamically loads every feature module from ./features/
 *
 * To add a new feature:
 *  - Create a file in ./features/  (e.g. features/my-feature.js)
 *  - Export an  init(contentContainer)  function from it
 *  - Add an entry to the FEATURES array below
 */

import { extension_settings } from '../../../extensions.js';

const SETTINGS_KEY = 'enhancements';

// ---------------------------------------------------------------------------
// Register features here — path is relative to this file
// ---------------------------------------------------------------------------

const FEATURES = [
    { name: 'PromptOptimizer', path: './features/prompt-optimizer.js' },
    { name: 'AvatarVision', path: './features/avatar-vision.js' },
    { name: 'CustomVectors', path: './features/custom-vectors.js' },
    { name: 'AutoModelFetch', path: './features/auto-model-fetch.js' },
    { name: 'CustomEndpointType', path: './features/custom-endpoint-type.js' },
    // StructuredPrefill loads AFTER CustomEndpointType so its window.fetch
    // wrapper is the outermost one: it reshapes the request body first and
    // unwraps the JSON response last.
    { name: 'StructuredPrefill', path: './features/structured-prefill.js' },
    { name: 'EnhancedTts', path: './features/enhanced-tts.js' },
    { name: 'StoryAgents', path: './features/story-agents.js' },
    { name: 'SceneComics', path: './features/scene-comics.js' },
    // { name: 'NextFeature', path: './features/next-feature.js' },
];

// ---------------------------------------------------------------------------
// Settings drawer shell (features append their own controls inside)
// ---------------------------------------------------------------------------

const drawerHtml = `
<div id="enhancements_settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <div class="flex-container alignitemscenter margin0">
                <b>Enhancements</b>
            </div>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content" id="enhancements_drawer_content">
        </div>
    </div>
</div>`;

// ---------------------------------------------------------------------------
// Initialisation
// ---------------------------------------------------------------------------

jQuery(async () => {
    // Ensure shared settings bucket
    if (!extension_settings[SETTINGS_KEY]) {
        extension_settings[SETTINGS_KEY] = {};
    }

    // Mount the drawer shell
    const container = $('<div id="enhancements_container" class="extension_container"></div>');
    container.append(drawerHtml);
    $('#extensions_settings2').append(container);

    const contentContainer = $('#enhancements_drawer_content');

    // Dynamically load and init every registered feature
    // Using import.meta.url to build absolute URLs avoids relative-path ambiguity.
    // We append a per-page-load cache-buster so reverse proxies / Cloudflare
    // tunnels can't serve stale feature modules during active development.
    const baseUrl = new URL('.', import.meta.url).href;
    const cacheBust = `?v=${Date.now()}`;
    let loaded = 0;

    for (const feature of FEATURES) {
        try {
            const featureUrl = new URL(feature.path, baseUrl).href + cacheBust;
            const module = await import(featureUrl);
            module.init(contentContainer);
            loaded++;
            console.log(`[Enhancements] Feature "${feature.name}" loaded`);
        } catch (err) {
            console.error(`[Enhancements] Failed to load feature "${feature.name}" from ${feature.path}:`, err);
        }
    }

    console.log(`[Enhancements] Extension loaded (${loaded}/${FEATURES.length} features)`);
});
