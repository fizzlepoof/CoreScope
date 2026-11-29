#!/usr/bin/env node
'use strict';

// PRO-1427 finding 2 behavioral RED: preview/confirmation invalidation and
// async lifecycle ownership for the public proposal surface. This drives the
// REAL registered page module (public/region-scope.js) inside a vm sandbox
// with a mock DOM, mock fetch and controllable FileReader — no source regex.

const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { fromRepositoryRoot } = require('../helpers/repository-root');

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log('  \u2713 ' + name); }
  catch (error) {
    failed++; failures.push(name);
    console.error('  \u2717 ' + name + ': ' + error.message);
  }
}

function serializeForm(dom) {
  return JSON.stringify({
    name: dom.get('region-proposal-name').value,
    parent: dom.get('region-proposal-parent').value,
    note: dom.get('region-proposal-note').value,
    text: String(dom.get('region-proposal-paste').value || ''),
  });
}

async function captureReviewed(sb) {
  if (sb.ctx.__proposalPosts.length === 0) sb.seedApproved([]);
  await flush(); // let loadDefinitions resolve and any pending review POST settle
  sb.click('region-proposal-review');
  sb.__reviewedSnapshot = serializeForm(sb.dom);
}

function findLastRenderedGeometry(ctx) {
  var renders = ctx.__geoJSONRenders || [];
  for (var index = renders.length - 1; index >= 0; index -= 1) {
    if (renders[index].renderedGeometry) return renders[index];
  }
  return null;
}

function makeElement(id, tag) {
  return {
    id: id,
    tagName: (tag || 'div').toUpperCase(),
    value: '',
    textContent: '',
    innerHTML: '',
    dataset: {},
    files: null,
    style: { setProperty: function () {} },
    classList: { add: function () {}, remove: function () {}, contains: function () { return false; } },
    children: [],
    listeners: {},
    addEventListener: function (type, handler) {
      (this.listeners[type] = this.listeners[type] || []).push(handler);
    },
    replaceChildren: function () { this.children.length = 0; },
    appendChild: function (child) { this.children.push(child); return child; },
  };
}

function makeStore() {
  var store = {};
  return {
    get: function (id) {
      if (!store[id]) store[id] = makeElement(id);
      return store[id];
    },
    has: function (id) { return Object.prototype.hasOwnProperty.call(store, id); },
  };
}

function deferred() {
  var out = {};
  out.promise = new Promise(function (resolve, reject) {
    out.resolve = resolve; out.reject = reject;
  });
  return out;
}

function installReader(ctx, mode) {
  ctx.FileReader = function MockFileReader() {
    var reader = this;
    reader.result = '';
    reader.onload = null;
    reader.onerror = null;
    reader.readAsText = function (file) {
      if (mode === 'error') {
        setTimeout(function () { if (reader.onerror) reader.onerror(); }, 0);
        return;
      }
      var content = mode === 'slow' ? file.slowContent : file.content;
      setTimeout(function () {
        reader.result = content;
        if (reader.onload) reader.onload();
      }, 0);
    };
  };
}

function buildSandbox() {
  var dom = makeStore();
  var fetchCalls = [];
  var fetchQueue = [];
  var ctx = {
    console: console,
    setTimeout: setTimeout, clearTimeout: clearTimeout,
    TextEncoder: TextEncoder, URLSearchParams: URLSearchParams,
    Promise: Promise, Set: Set, Map: Map, Math: Math, Number: Number,
    String: String, Array: Array, Object: Object, JSON: JSON, Error: Error,
    RegExp: RegExp, Boolean: Boolean, Date: Date, Infinity: Infinity, NaN: NaN,
    parseInt: parseInt, parseFloat: parseFloat, isNaN: isNaN,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  var historyState = { state: null };
  ctx.history = { replaceState: function () {}, state: null };
  ctx.location = { hash: '' };
  Object.defineProperty(ctx.history, 'state', { get: function () { return historyState.state; } });
  ctx.__windowListeners = {};
  ctx.addEventListener = function (type, handler) {
    (ctx.__windowListeners[type] = ctx.__windowListeners[type] || []).push(handler);
  };
  ctx.removeEventListener = function () {};
  ctx.document = {
    getElementById: function (id) { return dom.get(id); },
    createElement: function (tag) { return makeElement('created-' + tag, tag); },
    createDocumentFragment: function () { return makeElement('fragment'); },
    addEventListener: function () {},
    documentElement: { style: {} },
  };
  ctx.getComputedStyle = function () { return { getPropertyValue: function () { return ''; } }; };
  ctx.fetch = function (url, options) {
    var entry = { url: url, options: options };
    fetchCalls.push(entry);
    // Definitions polls are served from the queue first (init/reload only);
    // proposal POSTs always get their own controllable deferred.
    var isDefs = String(url).indexOf('hash-region-definitions') >= 0;
    var next = (isDefs && fetchQueue.length) ? fetchQueue.shift() : deferred();
    entry.deferred = next;
    return next.promise;
  };
  ctx.__fetchCalls = fetchCalls;
  ctx.__fetchQueue = fetchQueue;
  function isDefinitionsCall(entry) {
    return String(entry.url).indexOf('hash-region-definitions') >= 0;
  }
  Object.defineProperty(ctx, '__proposalPosts', {
    get: function () { return fetchCalls.filter(function (entry) { return !isDefinitionsCall(entry); }); },
  });

  // Minimal Leaflet stub: every chainable op returns a token object.
  function leafToken(extra) {
    var token = extra || {};
    token.addTo = function () { return token; };
    token.clearLayers = function () {};
    token.remove = function () {};
    token.on = function () {};
    token.setView = function () { return token; };
    token.fitBounds = function () {};
    token.getZoom = function () { return 7; };
    token.getContainer = function () { return makeElement('map-container'); };
    return token;
  }
  ctx.__geoJSONRenders = [];
  ctx.L = {
    map: function () { return leafToken(); },
    layerGroup: function () { return leafToken(); },
    tileLayer: function () { return leafToken(); },
    geoJSON: function (geometry) {
      var token = leafToken();
      token.renderedGeometry = geometry;
      ctx.__geoJSONRenders.push(token);
      return token;
    },
  };

  // SPA hook the page module expects.
  ctx.registerPage = function (name, mod) { ctx.__pages[ctx.__pages.length] = [name, mod]; };
  ctx.__pages = [];

  // Shared helpers must exist as browser globals for the page runtime.
  var storageMap = {};
  ctx.localStorage = {
    getItem: function (key) { return Object.prototype.hasOwnProperty.call(storageMap, key) ? storageMap[key] : null; },
    setItem: function (key, value) { storageMap[key] = String(value); },
    removeItem: function (key) { delete storageMap[key]; },
  };
  var helperSource = fs.readFileSync(fromRepositoryRoot('public/region-scope-helpers.js'), 'utf8');
  vm.createContext(ctx);
  vm.runInContext(helperSource, ctx);
  assert.ok(ctx.RegionScopeHelpers, 'RegionScopeHelpers must load in the sandbox');
  var proposalSource = fs.readFileSync(fromRepositoryRoot('public/region-scope-proposals.js'), 'utf8');
  vm.runInContext(proposalSource, ctx);
  assert.ok(ctx.RegionProposalHelpers, 'RegionProposalHelpers must load in the sandbox');

  var pageSource = fs.readFileSync(fromRepositoryRoot('public/region-scope.js'), 'utf8');
  vm.runInContext(pageSource, ctx);
  assert.strictEqual(ctx.__pages.length, 1, 'region-scope module registers exactly one page');
  assert.strictEqual(ctx.__pages[0][0], 'region-scope', 'page route is region-scope');

  var sandbox = {
    ctx: ctx,
    dom: dom,
    seedApproved: function (list) {
      var seed = deferred();
      seed.promise = seed.promise.then(function () { return undefined; });
      seed.resolve({ ok: true, status: 200, json: async function () { return list; } });
      fetchQueue.unshift(seed);
    },
    fetchCalls: fetchCalls,
    fetchQueue: fetchQueue,
    page: ctx.__pages[0][1],
    init: function () { sandbox.page.init(makeElement('container')); },
    destroy: function () { sandbox.page.destroy(); },
    click: function (id) {
      var el = dom.get(id);
      var handlers = el.listeners.click || [];
      handlers.forEach(function (handler) { handler({ target: el }); });
    },
    change: function (id) {
      var el = dom.get(id);
      (el.listeners.change || []).forEach(function (handler) { handler({ target: el }); });
    },
    status: function () { return dom.get('region-proposal-preview-status').textContent; },
    confirmation: function () { return dom.get('region-proposal-confirmation').textContent; },
  };
  return sandbox;
}

var POLY_A = JSON.stringify({
  type: 'Polygon',
  coordinates: [[[0, 0], [0.02, 0], [0.02, 0.02], [0, 0.02], [0, 0]]],
});
var POLY_B = JSON.stringify({
  type: 'Polygon',
  coordinates: [[[5, 5], [5.02, 5], [5.02, 5.02], [5, 5.02], [5, 5]]],
});

function flush() {
  return new Promise(function (resolve) { setTimeout(resolve, 0); });
}

async function main() {
  await runAll();
}

function runAll() {
  var chain = Promise.resolve();
  TESTS.forEach(function (entry) {
    chain = chain.then(function () { return test(entry[0], entry[1]); });
  });
  return chain.then(function () {
    console.log('region proposal lifecycle contract: ' + passed + ' pass, ' + failed + ' fail');
    if (failed) {
      console.log('failing cases: ' + failures.join(' | '));
      process.exit(1);
    }
    process.exit(0);
  });
}

var TESTS = [];
function caseOf(name, fn) { TESTS.push([name, fn]); }
  caseOf('RED: edit after Check invalidates the reviewed candidate and blocks blind submission', async function () {
    var sb = buildSandbox();
    installReader(sb.ctx, 'fast');
    sb.init();
    sb.dom.get('region-proposal-paste').value = POLY_A;
    sb.dom.get('region-proposal-name').value = 'first bay';
    await captureReviewed(sb);
    assert.match(sb.status(), /#first bay/, 'review shows the reviewed candidate name');
    // Visitor edits the name AFTER reviewing. Submit must not silently review a
    // different candidate and post it without an explicit re-check.
    sb.dom.get('region-proposal-name').value = 'edited after review';
    sb.click('region-proposal-submit');
    assert.strictEqual(sb.ctx.__proposalPosts.length, 0,
      'submitting an un-reviewed (edited-after-review) candidate must POST nothing: ' + sb.ctx.__proposalPosts.length);
    assert.match(sb.status(), /check the proposal again|reviewed proposal is stale|review it again/i,
      'status must tell the visitor the reviewed candidate went stale');
  });

  caseOf('RED: submit posts exactly the last reviewed candidate', async function () {
    var sb = buildSandbox();
    installReader(sb.ctx, 'fast');
    sb.init();
    sb.fetchQueue.push(deferred());
    sb.dom.get('region-proposal-paste').value = POLY_A;
    sb.dom.get('region-proposal-name').value = 'first bay';
    await captureReviewed(sb);
    sb.dom.get('region-proposal-note').value = 'added after review';
    sb.click('region-proposal-submit');
    assert.strictEqual(sb.ctx.__proposalPosts.length, 0,
      'a note edited after review must also require an explicit re-check before POST');
    // Re-check now locks the new note in, and submit posts exactly it.
    await captureReviewed(sb);
    sb.click('region-proposal-submit');
    assert.strictEqual(sb.ctx.__proposalPosts.length, 1, 're-checked candidate submits exactly once');
    var body = JSON.parse(sb.ctx.__proposalPosts[0].options.body);
    assert.strictEqual(body.note, 'added after review', 'posted note equals the reviewed note');
    assert.strictEqual(body.name, '#first bay', 'posted name equals the reviewed name');
  });

  caseOf('RED: superseded file read cannot overwrite a newer paste', async function () {
    var sb = buildSandbox();
    installReader(sb.ctx, 'slow');
    sb.init();
    // Start a slow upload whose text carries POLY_B geometry.
    var chooser = sb.dom.get('region-proposal-file');
    chooser.files = [{ name: 'old.geojson', content: POLY_B, slowContent: POLY_B }];
    sb.change('region-proposal-file');
    // While the read is pending, the visitor pastes a newer candidate.
    sb.dom.get('region-proposal-paste').value = POLY_A;
    await flush(); await flush();
    assert.strictEqual(sb.dom.get('region-proposal-paste').value, POLY_A,
      'a superseded upload completion must not clear or replace the newer pasted GeoJSON');
    sb.dom.get('region-proposal-name').value = 'paste wins';
    await captureReviewed(sb);
    assert.doesNotMatch(sb.status(), /Cannot preview/, 'newer paste previews cleanly');
    // The reviewed geometry must be POLY_A: its bounds sit near 5,5 only for the stale upload.
    var token = findLastRenderedGeometry(sb.ctx);
    assert.ok(token, 'a candidate geometry was rendered during review');
    assert.deepStrictEqual(token.renderedGeometry, JSON.parse(POLY_A),
      'the reviewed and previewed geometry is the newer paste, not the stale upload text');
  });

  caseOf('RED: a late response for a superseded submission cannot confirm after remount', async function () {
    var sb = buildSandbox();
    installReader(sb.ctx, 'fast');
    sb.init();
    sb.fetchQueue.push(deferred());
    sb.dom.get('region-proposal-paste').value = POLY_A;
    sb.dom.get('region-proposal-name').value = 'first bay';
    await captureReviewed(sb);
    sb.click('region-proposal-submit');
    assert.strictEqual(sb.ctx.__proposalPosts.length, 1, 'reviewed candidate submits once');
    // Visitor navigates away (SPA destroy + remount) while the POST is in flight.
    sb.destroy();
    sb.page.init(makeElement('container'));
    var pending = sb.ctx.__proposalPosts[0].deferred;
    pending.resolve({ ok: true, status: 200, json: async function () {
      return { proposalId: 99, proposalName: '#ghost', revision: 1, status: 'pending' };
    } });
    await flush(); await flush();
    assert.strictEqual(sb.dom.get('region-proposal-confirmation').textContent, '',
      'a stale completion after navigation/remount must not write a confirmation into the new page instance');
  });

  caseOf('GREEN-side guard: clean reviewed candidate still submits exactly once with its key', async function () {
    var sb = buildSandbox();
    installReader(sb.ctx, 'fast');
    sb.init();
    sb.fetchQueue.push(deferred());
    sb.dom.get('region-proposal-paste').value = POLY_A;
    sb.dom.get('region-proposal-name').value = 'first bay';
    await captureReviewed(sb);
    sb.click('region-proposal-submit');
    assert.strictEqual(sb.ctx.__proposalPosts.length, 1, 'reviewed candidate submits once');
    var body = JSON.parse(sb.ctx.__proposalPosts[0].options.body);
    assert.strictEqual(body.name, '#first bay', 'posted name is the reviewed one');
    assert.strictEqual(body.note, '', 'posted note matches reviewed state');
    assert.deepStrictEqual(body.geometry, JSON.parse(POLY_A), 'posted geometry is the reviewed candidate verbatim');
    sb.ctx.__proposalPosts[0].deferred.resolve({ ok: true, status: 200, json: async function () {
      return { proposalId: 4, proposalName: '#first bay', revision: 1, status: 'pending' };
    } });
    await flush(); await flush();
    assert.match(sb.confirmation(), /#first bay/, 'confirmation reports the recorded stable acknowledgement');
  });


main().catch(function (error) {
  console.error('harness error: ' + (error && error.stack || error));
  process.exit(2);
});
